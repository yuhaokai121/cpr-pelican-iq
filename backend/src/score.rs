//! 判定：从模型回复中取出 HTML 并打分（鹈鹕题），或取出最终答案判断对错（糖果题）
//!
//! 鹈鹕题除了原有 6 项特征检查，还分析车轮的转动方式（`motion`）：
//! - CSS 动画转车轮时，SVG 元素默认以画布原点（`0 0`）为旋转中心；只写 `transform-origin: center` 而没有
//!   `transform-box: fill-box` 时，中心是整个画布的中心。车轮画在别处时就会绕着画布转、飞出画面；
//! - CSS / SMIL 的旋转会覆盖元素原来的 `transform`（比如把车轮移到位的 translate），车轮会跳到原点；
//! - SMIL `animateTransform type="rotate"` 的中心坐标不在车轮上，也会绕着别处转。
//! 这些只能发现「写法上必然出错」的情况；脚本驱动的动画由页面实际播放后复核（`Visual`）。

use crate::store::{Checks, Visual};
use regex_lite::Regex;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;

// ---------------------------------------------------------------- 取 HTML

/// 模型常把代码包在 Markdown 代码块里；优先取 html 代码块，其次取任意代码块，最后用原文
pub fn extract_html(reply: &str) -> String {
    let lower = reply.to_ascii_lowercase();
    for fence in ["```html", "```htm", "```xml", "```svg", "```"] {
        if let Some(start) = lower.find(fence) {
            let body_start = match reply[start..].find('\n') {
                Some(offset) => start + offset + 1,
                None => continue,
            };
            let body_end = reply[body_start..]
                .find("```")
                .map_or(reply.len(), |offset| body_start + offset);
            let body = reply[body_start..body_end].trim();
            if !body.is_empty() {
                return body.to_owned();
            }
        }
    }
    let start = ["<!doctype", "<html", "<svg"]
        .iter()
        .filter_map(|tag| lower.find(tag))
        .min()
        .unwrap_or(0);
    reply[start..].trim().to_owned()
}

// ---------------------------------------------------------------- 鹈鹕题

pub struct Evaluation {
    pub checks: Checks,
    pub score: u8,
    pub issues: Vec<String>,
    pub scripted: bool,
}

/// 严重程度：Major 直接判降智（车轮必然飞走 / 跳走），Minor 最多判疑似降智
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub enum Severity {
    Minor,
    Major,
}

pub fn evaluate(html: &str, finish_reason: Option<&str>) -> Evaluation {
    let lower = html.to_ascii_lowercase();
    let has = |needle: &str| lower.contains(needle);
    let count = |needle: &str| lower.matches(needle).count();
    let truncated = matches!(
        finish_reason,
        Some("length" | "incomplete" | "max_output_tokens" | "content_filter")
    );
    let motion = analyze_motion(html);
    let mut checks = Checks {
        svg: has("<svg") && has("</svg>"),
        animation: has("<animate")
            || has("@keyframes")
            || has("requestanimationframe")
            || has(".animate(")
            || has("setinterval"),
        wheels: count("<circle") + count("<ellipse") >= 2
            || count(" a ") + count("arc") >= 2
            || has("wheel"),
        pelican: has("pelican")
            || html.contains("鹈鹕")
            || has("beak")
            || has("pouch")
            || html.contains("喙"),
        complete: !truncated
            && if has("<html") {
                has("</html>")
            } else {
                has("</svg>")
            },
        substantial: html.len() >= 2000,
        motion: motion.is_empty(),
    };
    if !checks.svg {
        checks.motion = false;
    }
    let passed = [
        checks.svg,
        checks.animation,
        checks.wheels,
        checks.pelican,
        checks.complete,
        checks.substantial,
    ]
    .into_iter()
    .filter(|passed| *passed)
    .count();
    let mut score = if !checks.svg {
        0
    } else {
        match passed {
            6 => 3,
            4 | 5 => 2,
            2 | 3 => 1,
            _ => 0,
        }
    };
    let mut issues = Vec::new();
    if truncated {
        issues.push("输出被截断".to_owned());
    }
    match motion.iter().map(|(severity, _)| *severity).max() {
        Some(Severity::Major) => score = 0,
        Some(Severity::Minor) => score = score.min(1),
        None => {}
    }
    issues.extend(motion.into_iter().map(|(_, text)| text));
    Evaluation {
        checks,
        score,
        issues,
        scripted: has("<script"),
    }
}

/// 叠加页面复核：车轮实际脱落判降智；画面完全不动最多判疑似
pub fn apply_visual(static_score: u8, visual: Option<&Visual>) -> u8 {
    match visual {
        Some(visual) if visual.wheels_detached => 0,
        Some(visual) if visual.static_scene => static_score.min(1),
        _ => static_score,
    }
}

// ---------------------------------------------------------------- 糖果题

static FINAL_ANSWER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:最终答案|最终结果|最少需要|最少取出|答案)\s*(?:是|为|：|:|=)?\s*[\*`【\[]*\s*(\d{1,6})").expect("regex")
});
static BOXED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\\boxed\{\s*(\d{1,6})\s*\}").expect("regex"));
static NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\d{1,6}").expect("regex"));

/// 取最终答案：「最终答案：N」→ \boxed{N} → 最后一行的最后一个数 → 全文最后一个数
pub fn candy_answer(reply: &str) -> Option<String> {
    let text = reply.trim();
    if let Some(found) = FINAL_ANSWER.captures_iter(text).last() {
        return Some(normalize_number(&found[1]));
    }
    if let Some(found) = BOXED.captures_iter(text).last() {
        return Some(normalize_number(&found[1]));
    }
    if let Some(line) = text.lines().rev().find(|line| !line.trim().is_empty()) {
        if let Some(found) = NUMBER.find_iter(line).last() {
            return Some(normalize_number(found.as_str()));
        }
    }
    NUMBER
        .find_iter(text)
        .last()
        .map(|found| normalize_number(found.as_str()))
}

fn normalize_number(value: &str) -> String {
    let trimmed = value.trim_start_matches('0');
    if trimmed.is_empty() { "0".to_owned() } else { trimmed.to_owned() }
}

pub fn judge_candy(reply: &str, expected: &str) -> (bool, Option<String>) {
    let answer = candy_answer(reply);
    let expected = if expected.chars().all(|c| c.is_ascii_digit()) {
        normalize_number(expected)
    } else {
        expected.trim().to_owned()
    };
    let passed = answer.as_deref() == Some(expected.as_str());
    (passed, answer)
}

// ---------------------------------------------------------------- 车轮转动分析

#[derive(Clone, Copy, Debug, PartialEq)]
struct Circle {
    cx: f64,
    cy: f64,
    r: f64,
}

#[derive(Debug)]
struct Element {
    name: String,
    attrs: BTreeMap<String, String>,
    parent: Option<usize>,
    /// 自己是圆 / 椭圆时是自己的几何，否则是第一个后代圆
    circle: Option<Circle>,
}

impl Element {
    fn attr(&self, name: &str) -> Option<&str> {
        self.attrs.get(name).map(String::as_str)
    }
    fn classes(&self) -> impl Iterator<Item = &str> {
        self.attr("class").unwrap_or("").split_ascii_whitespace()
    }
}

const WHEEL_WORDS: [&str; 6] = ["wheel", "tire", "tyre", "rim", "spoke", "轮"];

fn wheel_like(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    WHEEL_WORDS.iter().any(|word| lower.contains(word))
}

const MAX_ELEMENTS: usize = 20_000;
const VOID: [&str; 8] = ["br", "img", "meta", "link", "input", "hr", "source", "wbr"];

/// 轻量标签扫描：建元素树，跳过注释、脚本、样式内容
fn scan(html: &str) -> Vec<Element> {
    let bytes = html.as_bytes();
    let lower = html.to_ascii_lowercase();
    let mut elements: Vec<Element> = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    let mut index = 0;
    while index < bytes.len() && elements.len() < MAX_ELEMENTS {
        let Some(offset) = html[index..].find('<') else { break };
        index += offset;
        if lower[index..].starts_with("<!--") {
            index = lower[index..].find("-->").map_or(bytes.len(), |end| index + end + 3);
            continue;
        }
        if lower[index..].starts_with("<!") || lower[index..].starts_with("<?") {
            index = html[index..].find('>').map_or(bytes.len(), |end| index + end + 1);
            continue;
        }
        if lower[index..].starts_with("</") {
            let end = html[index..].find('>').map_or(bytes.len(), |end| index + end);
            let name = lower[index + 2..end].trim().to_owned();
            if let Some(position) = stack.iter().rposition(|&element| elements[element].name == name) {
                stack.truncate(position);
            }
            index = (end + 1).min(bytes.len());
            continue;
        }
        // 开始标签
        let mut cursor = index + 1;
        let name_start = cursor;
        while cursor < bytes.len() && (bytes[cursor].is_ascii_alphanumeric() || matches!(bytes[cursor], b'-' | b':' | b'_')) {
            cursor += 1;
        }
        if cursor == name_start {
            index += 1;
            continue;
        }
        let name = lower[name_start..cursor].to_owned();
        let mut attrs = BTreeMap::new();
        let mut self_closing = false;
        loop {
            while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
            if cursor >= bytes.len() {
                break;
            }
            match bytes[cursor] {
                b'>' => {
                    cursor += 1;
                    break;
                }
                b'/' => {
                    self_closing = true;
                    cursor += 1;
                    continue;
                }
                _ => {}
            }
            let attr_start = cursor;
            while cursor < bytes.len() && !bytes[cursor].is_ascii_whitespace() && !matches!(bytes[cursor], b'=' | b'>' | b'/') {
                cursor += 1;
            }
            let attr_name = lower[attr_start..cursor].to_owned();
            while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
            let mut value = String::new();
            if cursor < bytes.len() && bytes[cursor] == b'=' {
                cursor += 1;
                while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                    cursor += 1;
                }
                if cursor < bytes.len() && (bytes[cursor] == b'"' || bytes[cursor] == b'\'') {
                    let quote = bytes[cursor] as char;
                    let value_start = cursor + 1;
                    let value_end = html[value_start..].find(quote).map_or(bytes.len(), |end| value_start + end);
                    value = html[value_start..value_end].to_owned();
                    cursor = (value_end + 1).min(bytes.len());
                } else {
                    let value_start = cursor;
                    while cursor < bytes.len() && !bytes[cursor].is_ascii_whitespace() && bytes[cursor] != b'>' {
                        cursor += 1;
                    }
                    value = html[value_start..cursor].to_owned();
                }
            }
            if !attr_name.is_empty() {
                attrs.insert(attr_name, value);
            }
            if cursor == attr_start {
                cursor += 1;
            }
        }
        let parent = stack.last().copied();
        let circle = own_circle(&name, &attrs);
        elements.push(Element { name: name.clone(), attrs, parent, circle });
        let id = elements.len() - 1;
        if let Some(circle) = circle {
            let mut ancestor = parent;
            while let Some(current) = ancestor {
                if elements[current].circle.is_none() {
                    elements[current].circle = Some(circle);
                }
                ancestor = elements[current].parent;
            }
        }
        if name == "script" || name == "style" {
            if !self_closing {
                let close = format!("</{name}");
                cursor = lower[cursor..].find(&close).map_or(bytes.len(), |end| cursor + end);
            }
        } else if !self_closing && !VOID.contains(&name.as_str()) {
            stack.push(id);
        }
        index = cursor;
    }
    elements
}

fn number(value: Option<&str>) -> Option<f64> {
    let text = value?.trim().trim_end_matches("px").trim();
    text.parse::<f64>().ok().filter(|value| value.is_finite())
}

fn own_circle(name: &str, attrs: &BTreeMap<String, String>) -> Option<Circle> {
    let get = |key: &str| number(attrs.get(key).map(String::as_str));
    match name {
        "circle" => Some(Circle {
            cx: get("cx").unwrap_or(0.0),
            cy: get("cy").unwrap_or(0.0),
            r: get("r")?,
        }),
        "ellipse" => Some(Circle {
            cx: get("cx").unwrap_or(0.0),
            cy: get("cy").unwrap_or(0.0),
            r: get("rx")?.max(get("ry").unwrap_or(0.0)),
        }),
        _ => None,
    }
}

/// 画布大小：第一个 svg 的 viewBox，其次 width / height
fn canvas(elements: &[Element]) -> (f64, f64) {
    for element in elements.iter().filter(|element| element.name == "svg") {
        if let Some(view_box) = element.attr("viewbox") {
            let numbers: Vec<f64> = view_box
                .split(|c: char| c.is_ascii_whitespace() || c == ',')
                .filter_map(|part| part.parse().ok())
                .collect();
            if numbers.len() == 4 && numbers[2] > 0.0 && numbers[3] > 0.0 {
                return (numbers[2], numbers[3]);
            }
        }
        if let (Some(width), Some(height)) = (number(element.attr("width")), number(element.attr("height"))) {
            if width > 0.0 && height > 0.0 {
                return (width, height);
            }
        }
    }
    (800.0, 600.0)
}

/// 元素或其祖先的 id / class 像车轮
fn element_wheel_like(elements: &[Element], index: usize) -> bool {
    let mut current = Some(index);
    let mut depth = 0;
    while let Some(id) = current {
        let element = &elements[id];
        if element.attr("id").is_some_and(wheel_like) || element.attr("class").is_some_and(wheel_like) {
            return true;
        }
        current = element.parent;
        depth += 1;
        if depth > 3 {
            break;
        }
    }
    false
}

// ---- CSS

struct Rule {
    selectors: Vec<String>,
    declarations: BTreeMap<String, String>,
}

static STYLE_BLOCK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<style[^>]*>(.*?)</style>").expect("regex"));
static COMMENT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)/\*.*?\*/").expect("regex"));
static KEYFRAMES_HEAD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)@(?:-webkit-|-moz-)?keyframes\s+([\w-]+)\s*\{").expect("regex"));
static PLAIN_RULE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"([^{}@;]+)\{([^{}]*)\}").expect("regex"));
static TRANSLATE_NUMBERS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)translate[xy]?\(([^)]*)\)").expect("regex"));

/// 取出 `{` 起的平衡括号块，返回（块内文本，块结束位置）
fn block(text: &str, open: usize) -> (String, usize) {
    let mut depth = 0;
    for (offset, character) in text[open..].char_indices() {
        match character {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return (text[open + 1..open + offset].to_owned(), open + offset + 1);
                }
            }
            _ => {}
        }
    }
    (text[open + 1..].to_owned(), text.len())
}

struct Keyframes {
    rotates: bool,
    translates_far: bool,
    translates: bool,
}

fn parse_css(html: &str) -> (BTreeMap<String, Keyframes>, Vec<Rule>) {
    let mut keyframes = BTreeMap::new();
    let mut rules = Vec::new();
    for style in STYLE_BLOCK.captures_iter(html) {
        let css = COMMENT.replace_all(&style[1], "").into_owned();
        let mut rest = String::new();
        let mut cursor = 0;
        while let Some(found) = KEYFRAMES_HEAD.captures(&css[cursor..]) {
            let whole = found.get(0).expect("match");
            let name = found[1].to_ascii_lowercase();
            let open = cursor + whole.end() - 1;
            rest.push_str(&css[cursor..cursor + whole.start()]);
            let (body, end) = block(&css, open);
            let lower = body.to_ascii_lowercase();
            let far = TRANSLATE_NUMBERS.captures_iter(&lower).any(|args| {
                args[1]
                    .split(|c: char| c == ',' || c.is_ascii_whitespace())
                    .filter_map(|part| part.trim().trim_end_matches("px").parse::<f64>().ok())
                    .any(|value| value.abs() > 40.0)
            });
            keyframes.insert(
                name,
                Keyframes {
                    rotates: lower.contains("rotate("),
                    translates: lower.contains("translate"),
                    translates_far: far,
                },
            );
            cursor = end;
        }
        rest.push_str(&css[cursor..]);
        for found in PLAIN_RULE.captures_iter(&rest) {
            let selectors = found[1]
                .split(',')
                .map(|selector| selector.trim().to_owned())
                .filter(|selector| !selector.is_empty())
                .collect::<Vec<_>>();
            if selectors.is_empty() {
                continue;
            }
            rules.push(Rule {
                selectors,
                declarations: declarations(&found[2]),
            });
        }
    }
    (keyframes, rules)
}

fn declarations(text: &str) -> BTreeMap<String, String> {
    text.split(';')
        .filter_map(|item| item.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_ascii_lowercase()))
        .collect()
}

/// 选择器最后一个复合部分：标签、id、class（忽略伪类和属性）
struct Compound {
    tag: Option<String>,
    id: Option<String>,
    classes: Vec<String>,
}

fn last_compound(selector: &str) -> Option<Compound> {
    let last = selector
        .split(|c: char| c.is_ascii_whitespace() || c == '>' || c == '+' || c == '~')
        .filter(|part| !part.is_empty())
        .last()?;
    let last = last.split(':').next().unwrap_or("");
    let last = last.split('[').next().unwrap_or("");
    let mut tag = String::new();
    let mut id = None;
    let mut classes = Vec::new();
    let mut current = String::new();
    let mut mode = 't';
    let flush = |mode: char, current: &mut String, tag: &mut String, id: &mut Option<String>, classes: &mut Vec<String>| {
        if !current.is_empty() {
            match mode {
                '#' => *id = Some(std::mem::take(current)),
                '.' => classes.push(std::mem::take(current)),
                _ => *tag = std::mem::take(current),
            }
        }
    };
    for character in last.chars() {
        if character == '#' || character == '.' {
            flush(mode, &mut current, &mut tag, &mut id, &mut classes);
            mode = character;
        } else {
            current.push(character);
        }
    }
    flush(mode, &mut current, &mut tag, &mut id, &mut classes);
    if tag.is_empty() && id.is_none() && classes.is_empty() {
        return None;
    }
    Some(Compound {
        tag: (!tag.is_empty() && tag != "*").then(|| tag.to_ascii_lowercase()),
        id,
        classes,
    })
}

fn matches(element: &Element, compound: &Compound) -> bool {
    if compound.tag.as_ref().is_some_and(|tag| *tag != element.name) {
        return false;
    }
    if compound.id.as_ref().is_some_and(|id| element.attr("id") != Some(id.as_str())) {
        return false;
    }
    let classes: BTreeSet<&str> = element.classes().collect();
    compound.classes.iter().all(|class| classes.contains(class.as_str()))
}

/// 规则里的动画名
fn animation_names(declarations: &BTreeMap<String, String>) -> Vec<String> {
    let mut names = Vec::new();
    for key in ["animation", "animation-name", "-webkit-animation", "-webkit-animation-name"] {
        if let Some(value) = declarations.get(key) {
            for part in value.split(',') {
                for token in part.split_ascii_whitespace() {
                    names.push(token.to_owned());
                }
            }
        }
    }
    names
}

/// 按 transform-box / transform-origin 算出旋转中心（元素自身坐标系）
fn resolve_origin(origin: Option<&str>, fill_box: bool, canvas: (f64, f64), wheel: Circle) -> (f64, f64) {
    let (box_x, box_y, box_w, box_h) = if fill_box {
        (wheel.cx - wheel.r, wheel.cy - wheel.r, 2.0 * wheel.r, 2.0 * wheel.r)
    } else {
        (0.0, 0.0, canvas.0, canvas.1)
    };
    let Some(origin) = origin else {
        return (box_x, box_y);
    };
    let tokens: Vec<&str> = origin.split_ascii_whitespace().collect();
    let axis = |token: &str, horizontal: bool| -> Option<f64> {
        let (start, size) = if horizontal { (box_x, box_w) } else { (box_y, box_h) };
        match token {
            "left" | "top" => Some(start),
            "center" => Some(start + size / 2.0),
            "right" | "bottom" => Some(start + size),
            _ => {
                if let Some(percent) = token.strip_suffix('%') {
                    percent.parse::<f64>().ok().map(|value| start + size * value / 100.0)
                } else {
                    token.trim_end_matches("px").parse::<f64>().ok().map(|value| start + value)
                }
            }
        }
    };
    let (mut x_token, mut y_token) = (tokens.first().copied().unwrap_or("center"), tokens.get(1).copied().unwrap_or("center"));
    if matches!(x_token, "top" | "bottom") || matches!(y_token, "left" | "right") {
        std::mem::swap(&mut x_token, &mut y_token);
    }
    (
        axis(x_token, true).unwrap_or(box_x + box_w / 2.0),
        axis(y_token, false).unwrap_or(box_y + box_h / 2.0),
    )
}

fn distance(a: (f64, f64), b: (f64, f64)) -> f64 {
    ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt()
}

/// 偏离车轮中心的程度 → 严重程度
fn classify_offset(offset: f64, wheel: Circle) -> Option<Severity> {
    let tolerance = (wheel.r * 0.35).max(3.0);
    if offset <= tolerance {
        None
    } else if offset > wheel.r.max(10.0) {
        Some(Severity::Major)
    } else {
        Some(Severity::Minor)
    }
}

fn analyze_motion(html: &str) -> Vec<(Severity, String)> {
    let elements = scan(html);
    if elements.is_empty() {
        return Vec::new();
    }
    let canvas = canvas(&elements);
    let (keyframes, rules) = parse_css(html);
    let mut found: BTreeMap<&'static str, Severity> = BTreeMap::new();
    let mut note = |severity: Severity, text: &'static str| {
        let entry = found.entry(text).or_insert(severity);
        if severity > *entry {
            *entry = severity;
        }
    };

    // CSS：给车轮挂了旋转动画的规则
    for rule in &rules {
        let rotating: Vec<&Keyframes> = animation_names(&rule.declarations)
            .iter()
            .filter_map(|name| keyframes.get(name))
            .filter(|frames| frames.rotates || frames.translates_far)
            .collect();
        if rotating.is_empty() {
            continue;
        }
        for selector in &rule.selectors {
            let Some(compound) = last_compound(selector) else { continue };
            for (index, element) in elements.iter().enumerate() {
                if !matches(element, &compound) || !(wheel_like(selector) || element_wheel_like(&elements, index)) {
                    continue;
                }
                // 同一元素上所有相关规则的 transform-box / transform-origin（后写的覆盖先写的）
                let mut transform_box = None;
                let mut origin = None;
                for other in &rules {
                    if other.selectors.iter().filter_map(|s| last_compound(s)).any(|c| matches(element, &c)) {
                        if let Some(value) = other.declarations.get("transform-box") {
                            transform_box = Some(value.clone());
                        }
                        if let Some(value) = other.declarations.get("transform-origin") {
                            origin = Some(value.clone());
                        }
                    }
                }
                let inline = element.attr("style").map(declarations).unwrap_or_default();
                if let Some(value) = inline.get("transform-box") {
                    transform_box = Some(value.clone());
                }
                if let Some(value) = inline.get("transform-origin") {
                    origin = Some(value.clone());
                }
                if let Some(value) = element.attr("transform-origin") {
                    origin = Some(value.to_ascii_lowercase());
                }
                let fill_box = transform_box.as_deref().is_some_and(|value| value != "view-box");
                for frames in &rotating {
                    if frames.rotates {
                        if element.attr("transform").is_some_and(|value| value.to_ascii_lowercase().contains("translate")) && !frames.translates {
                            note(Severity::Major, "车轮的 CSS 旋转覆盖了它原来的 translate，车轮会跳离车架");
                        }
                        if let Some(wheel) = element.circle {
                            let center = resolve_origin(origin.as_deref(), fill_box, canvas, wheel);
                            if let Some(severity) = classify_offset(distance(center, (wheel.cx, wheel.cy)), wheel) {
                                note(severity, "车轮旋转中心不在车轮上（会绕着别处转、飞出去）");
                            }
                        }
                    } else if frames.translates_far {
                        note(Severity::Minor, "车轮有单独的大幅平移动画，可能和车架分离");
                    }
                }
            }
        }
    }

    // SMIL：animateTransform rotate
    for (index, element) in elements.iter().enumerate() {
        if element.name != "animatetransform" {
            continue;
        }
        if element.attr("type").map(str::to_ascii_lowercase).as_deref() != Some("rotate") {
            continue;
        }
        let target = element
            .attr("href")
            .or_else(|| element.attr("xlink:href"))
            .and_then(|href| href.strip_prefix('#'))
            .and_then(|id| elements.iter().position(|candidate| candidate.attr("id") == Some(id)))
            .or(element.parent);
        let Some(target) = target else { continue };
        if !element_wheel_like(&elements, target) && !element_wheel_like(&elements, index) {
            continue;
        }
        let additive_sum = element.attr("additive").map(str::to_ascii_lowercase).as_deref() == Some("sum");
        if !additive_sum
            && elements[target]
                .attr("transform")
                .is_some_and(|value| value.to_ascii_lowercase().contains("translate"))
        {
            note(Severity::Major, "车轮的 animateTransform 覆盖了它原来的 translate，车轮会跳离车架");
        }
        let Some(wheel) = elements[target].circle else { continue };
        let source = element
            .attr("values")
            .and_then(|values| values.split(';').next())
            .or_else(|| element.attr("from"))
            .unwrap_or("0");
        let numbers: Vec<f64> = source
            .split(|c: char| c == ',' || c.is_ascii_whitespace())
            .filter_map(|part| part.trim().parse().ok())
            .collect();
        let center = if numbers.len() >= 3 { (numbers[1], numbers[2]) } else { (0.0, 0.0) };
        if let Some(severity) = classify_offset(distance(center, (wheel.cx, wheel.cy)), wheel) {
            note(severity, "车轮旋转中心不在车轮上（会绕着别处转、飞出去）");
        }
    }

    found.into_iter().map(|(text, severity)| (severity, text.to_owned())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(svg: &str) -> String {
        let mut html = format!("<html><body><svg viewBox=\"0 0 800 600\"><!-- pelican beak -->{svg}</svg></body></html>");
        html.push_str(&" ".repeat(2000));
        html
    }

    #[test]
    fn extracts_fenced_html() {
        let reply = "这是代码：\n```html\n<!DOCTYPE html><html><svg></svg></html>\n```\n说明";
        assert_eq!(extract_html(reply), "<!DOCTYPE html><html><svg></svg></html>");
    }

    #[test]
    fn full_answer_gets_three_stars() {
        let html = page("<style>@keyframes spin{to{transform:rotate(360deg)}} .wheel{transform-box:fill-box;transform-origin:center;animation:spin 1s linear infinite}</style>\
            <g class=\"wheel\"><circle cx=\"200\" cy=\"450\" r=\"60\"/></g><g class=\"wheel\"><circle cx=\"520\" cy=\"450\" r=\"60\"/></g>");
        let result = evaluate(&html, Some("stop"));
        assert!(result.checks.motion, "{:?}", result.issues);
        assert_eq!(result.score, 3);
    }

    #[test]
    fn rotation_around_canvas_origin_is_degraded() {
        let html = page("<style>@keyframes spin{to{transform:rotate(360deg)}} .wheel{animation:spin 1s linear infinite}</style>\
            <circle class=\"wheel\" cx=\"200\" cy=\"450\" r=\"60\"/><circle class=\"wheel\" cx=\"520\" cy=\"450\" r=\"60\"/>");
        let result = evaluate(&html, Some("stop"));
        assert!(!result.checks.motion);
        assert_eq!(result.score, 0, "{:?}", result.issues);
    }

    #[test]
    fn origin_center_without_fill_box_is_degraded() {
        let html = page("<style>@keyframes spin{to{transform:rotate(360deg)}} #front-wheel{transform-origin:center;animation:spin 1s linear infinite}</style>\
            <g id=\"front-wheel\"><circle cx=\"600\" cy=\"470\" r=\"70\"/></g>");
        assert_eq!(evaluate(&html, None).score, 0);
    }

    #[test]
    fn absolute_origin_on_the_wheel_is_fine() {
        let html = page("<style>@keyframes spin{to{transform:rotate(360deg)}} .rear-wheel{transform-origin:200px 450px;animation:spin 1s linear infinite}</style>\
            <g class=\"rear-wheel\"><circle cx=\"200\" cy=\"450\" r=\"60\"/><circle cx=\"520\" cy=\"450\" r=\"60\"/></g>");
        assert!(evaluate(&html, None).checks.motion);
    }

    #[test]
    fn wheel_drawn_at_local_origin_is_fine() {
        let html = page("<style>@keyframes spin{to{transform:rotate(360deg)}} .spin{animation:spin 1s linear infinite}</style>\
            <g transform=\"translate(200 450)\"><g class=\"wheel spin\"><circle r=\"60\"/><circle r=\"5\"/></g></g><circle r=\"3\"/>");
        assert!(evaluate(&html, None).checks.motion);
    }

    #[test]
    fn css_rotation_overriding_translate_is_degraded() {
        let html = page("<style>@keyframes spin{to{transform:rotate(360deg)}} .wheel{animation:spin 1s linear infinite}</style>\
            <g class=\"wheel\" transform=\"translate(200 450)\"><circle r=\"60\"/></g><circle r=\"3\"/>");
        let result = evaluate(&html, None);
        assert_eq!(result.score, 0, "{:?}", result.issues);
    }

    #[test]
    fn smil_rotation_center() {
        let good = page("<g id=\"wheel1\"><circle cx=\"200\" cy=\"450\" r=\"60\"/><animateTransform attributeName=\"transform\" type=\"rotate\" from=\"0 200 450\" to=\"360 200 450\" dur=\"1s\" repeatCount=\"indefinite\"/></g><circle r=\"2\"/>");
        assert!(evaluate(&good, None).checks.motion);
        let bad = page("<g id=\"wheel1\"><circle cx=\"200\" cy=\"450\" r=\"60\"/><animateTransform attributeName=\"transform\" type=\"rotate\" from=\"0\" to=\"360\" dur=\"1s\" repeatCount=\"indefinite\"/></g><circle r=\"2\"/>");
        assert_eq!(evaluate(&bad, None).score, 0);
    }

    #[test]
    fn truncated_output_is_incomplete() {
        let html = page("<circle cx=\"1\" cy=\"1\" r=\"1\"/><circle cx=\"1\" cy=\"1\" r=\"1\"/><animate/>");
        let result = evaluate(&html, Some("length"));
        assert!(!result.checks.complete);
        assert!(result.issues.iter().any(|issue| issue.contains("截断")));
    }

    #[test]
    fn candy_answers() {
        assert_eq!(judge_candy("……所以至少 9+12=21 个。\n\n最终答案：21", "21"), (true, Some("21".into())));
        assert_eq!(judge_candy("最终答案: **21**", "21"), (true, Some("21".into())));
        assert_eq!(judge_candy("推理……28 个都可能不满足，所以答案是 29", "21"), (false, Some("29".into())));
        assert_eq!(judge_candy("中间算到 21，但最终答案：29", "21"), (false, Some("29".into())));
        assert_eq!(judge_candy("$\\boxed{21}$", "21"), (true, Some("21".into())));
        assert_eq!(judge_candy("至少要取 21 个", "21"), (true, Some("21".into())));
        assert_eq!(judge_candy("不知道", "21"), (false, None));
    }

    #[test]
    fn visual_overrides() {
        let detached = Visual { wheels_detached: true, ..Visual::default() };
        assert_eq!(apply_visual(3, Some(&detached)), 0);
        let still = Visual { static_scene: true, ..Visual::default() };
        assert_eq!(apply_visual(3, Some(&still)), 1);
        assert_eq!(apply_visual(2, None), 2);
    }
}
