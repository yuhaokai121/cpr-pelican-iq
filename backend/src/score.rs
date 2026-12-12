//! 从模型回复中取出 HTML，并按可机械判断的特征打分
//!
//! 这些检查只能区分"明显降智"（不画 SVG、没有动画、输出被截断、只有几行）与正常输出，
//! 画得像不像仍要看卡片缩略图人工判断

use crate::store::Checks;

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
    // 没有代码块时，截取从第一个标签开始的内容
    let start = ["<!doctype", "<html", "<svg"]
        .iter()
        .filter_map(|tag| lower.find(tag))
        .min()
        .unwrap_or(0);
    reply[start..].trim().to_owned()
}

pub fn evaluate(html: &str) -> (Checks, u8) {
    let lower = html.to_ascii_lowercase();
    let has = |needle: &str| lower.contains(needle);
    let count = |needle: &str| lower.matches(needle).count();

    let checks = Checks {
        svg: has("<svg") && has("</svg>"),
        animation: has("<animate")
            || has("@keyframes")
            || has("requestanimationframe")
            || has(".animate(")
            || has("setinterval"),
        // 两个车轮至少需要两个圆或椭圆（或用 path 画圆）
        wheels: count("<circle") + count("<ellipse") >= 2 || count(" a ") + count("arc") >= 2,
        pelican: has("pelican")
            || html.contains("鹈鹕")
            || has("beak")
            || has("pouch")
            || html.contains("喙"),
        complete: if has("<html") {
            has("</html>")
        } else {
            has("</svg>")
        },
        substantial: html.len() >= 2000,
    };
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
    let score = if !checks.svg {
        0
    } else {
        match passed {
            6 => 3,
            4 | 5 => 2,
            2 | 3 => 1,
            _ => 0,
        }
    };
    (checks, score)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_fenced_html() {
        let reply = "这是代码：\n```html\n<!DOCTYPE html><html><svg></svg></html>\n```\n说明";
        assert_eq!(
            extract_html(reply),
            "<!DOCTYPE html><html><svg></svg></html>"
        );
    }

    #[test]
    fn extracts_unfenced_html() {
        assert_eq!(extract_html("好的\n<html>x</html>"), "<html>x</html>");
    }

    #[test]
    fn scores_full_answer() {
        let mut html = String::from(
            "<html><style>@keyframes spin{}</style><svg><!-- pelican -->\
             <circle/><circle/></svg></html>",
        );
        html.push_str(&" ".repeat(2000));
        let (checks, score) = evaluate(&html);
        assert!(checks.svg && checks.animation && checks.wheels && checks.pelican);
        assert_eq!(score, 3);
    }

    #[test]
    fn no_svg_scores_zero() {
        assert_eq!(evaluate("<html><canvas></canvas></html>").1, 0);
    }
}
