//! Static bot replies. Never forward arbitrary post elements, active
//! mentions, image references or link targets supplied by a model.
use serde_json::Value;

pub(super) fn select<'a>(
    card: Option<&'a Value>,
    post: Option<&Value>,
) -> (Option<&'a Value>, Option<String>) {
    match (card, post) {
        (Some(card), None) => (Some(card), None),
        (None, Some(post)) => (None, encode(post)),
        // Ambiguous messages must not update an existing card either.
        _ => (None, None),
    }
}

fn span(value: &Value) -> bool {
    let Some(fields) = value.as_object() else {
        return false;
    };
    if value["tag"] != "text"
        || !value["text"].as_str().is_some_and(|s| !s.is_empty())
        || fields
            .keys()
            .any(|k| !matches!(k.as_str(), "tag" | "text" | "style"))
    {
        return false;
    }
    let Some(style) = fields.get("style") else {
        return true;
    };
    style.as_array().is_some_and(|styles| {
        styles.len() <= 2
            && (styles.len() < 2 || styles[0] != styles[1])
            && styles
                .iter()
                .all(|s| matches!(s.as_str(), Some("bold" | "italic")))
    })
}

// Keep in sync with safeMarkdown in richReply.ts. An md element occupies
// its own paragraph. Only inline code or a complete small table needs it.
fn display_markdown(text: &str) -> bool {
    if text.contains(['<', '>', '[', ']', '&', '@', '\\'])
        || text.contains("://")
        || text.to_ascii_lowercase().contains("www.")
        || text.chars().any(|c| c.is_control() && c != '\n')
    {
        return false;
    }
    let paired = |line: &str| line.matches('`').count().is_multiple_of(2);
    if !text.contains('\n') {
        return !text.contains('|') && text.contains('`') && paired(text);
    }
    let mut lines = text.split('\n');
    let header = lines.next().unwrap_or_default();
    let columns = header.matches('|').count().saturating_sub(1);
    let valid_row = |line: &str| {
        line.starts_with('|')
            && line.ends_with('|')
            && line.matches('|').count() == columns + 1
            && paired(line)
    };
    if !(2..=3).contains(&columns) || !valid_row(header) {
        return false;
    }
    let Some(divider) = lines.next().filter(|s| valid_row(s)) else {
        return false;
    };
    let valid_alignment = divider[1..divider.len() - 1].split('|').all(|cell| {
        let marks = cell.trim().trim_matches(':');
        !marks.is_empty() && marks.bytes().all(|b| b == b'-')
    });
    valid_alignment && lines.next().is_some_and(valid_row) && lines.all(valid_row)
}

fn paragraph(parts: &[Value]) -> bool {
    let [block] = parts else {
        return !parts.is_empty() && parts.iter().all(span);
    };
    let Some(text) = block["text"].as_str().filter(|text| !text.is_empty()) else {
        return false;
    };
    let Some(fields) = block.as_object() else {
        return false;
    };
    match block["tag"].as_str() {
        Some("md") => fields.len() == 2 && display_markdown(text),
        Some("code_block") => {
            fields.len() == 2
                || (fields.len() == 3
                    && block["language"].as_str().is_some_and(|lang| {
                        !lang.is_empty()
                            && lang.len() <= 16
                            && lang.bytes().all(|c| c.is_ascii_lowercase())
                    }))
        }
        _ => span(block),
    }
}

fn encode(post: &Value) -> Option<String> {
    let locale = post.get("zh_cn")?;
    let lines = locale.get("content")?.as_array()?;
    if post.as_object()?.len() != 1 || locale.as_object()?.len() != 1 || lines.is_empty() {
        return None;
    }
    for line in lines {
        let parts = line.as_array()?;
        if !paragraph(parts) {
            return None;
        }
    }
    // Feishu limits the whole request to 30 KB, including JSON escaping of
    // the content string. Leave space for the recipient, UUID and envelope.
    let body = serde_json::to_string(post).ok()?;
    (serde_json::to_vec(&body).ok()?.len() <= 28_000).then_some(body)
}

pub(super) fn body(encoded: Option<&str>, fallback: &str) -> (&'static str, String) {
    match encoded {
        Some(content) => ("post", content.to_owned()),
        None => {
            // Retain the plain message safety limit across all fallback paths.
            let text: String = fallback.chars().take(5000).collect();
            ("text", serde_json::json!({"text":text}).to_string())
        }
    }
}

pub(super) fn rejected(error: &str) -> bool {
    // Only retry explicit format, size or message-type rejections as plain
    // text. Never change payload on ambiguous delivery or moderation errors.
    let code = error
        .strip_prefix("飞书接口错误 ")
        .and_then(|s| s.split('，').next());
    matches!(code, Some("230001" | "230025" | "230054" | "99992402"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn message(part: Value) -> Value {
        json!({"zh_cn":{"content":[[part]]}})
    }

    #[test]
    fn accepts_native_text_with_optional_bold_and_italic() {
        let post = json!({"zh_cn":{"content":[
            [{"tag":"text","text":"结果","style":["bold"]},{"tag":"text","text":" 普通文字"}],
            [{"tag":"text","text":"第二段","style":["italic","bold"]}]
        ]}});
        let (card, encoded) = select(None, Some(&post));
        assert!(card.is_none());
        assert_eq!(
            serde_json::from_str::<Value>(&encoded.unwrap()).unwrap(),
            post
        );
        let card = json!({"elements":[]});
        assert_eq!(select(Some(&card), None), (Some(&card), None));
        assert_eq!(select(Some(&card), Some(&post)), (None, None));
    }

    #[test]
    fn accepts_display_blocks_only_in_their_own_paragraphs() {
        let code = json!({"tag":"code_block","language":"rust","text":"if a < b {\n    // **literal**\n}"});
        let table = json!({"tag":"md","text":"| 项目 | 结果 |\n| --- | ---: |\n| `app` | 42 |"});
        let post = json!({"zh_cn":{"content":[
            [{"tag":"text","text":"来源","style":["bold"]}],
            [{"tag":"md","text":"运行 `pnpm test`"}],
            [table], [code], [{"tag":"code_block","text":"| **raw** |"}]
        ]}});
        assert_eq!(
            serde_json::from_str::<Value>(&encode(&post).unwrap()).unwrap(),
            post
        );
        for block in [code, table] {
            assert!(
                encode(&json!({"zh_cn":{"content":[[block,{"tag":"text","text":"x"}]]}})).is_none()
            );
        }
    }

    #[test]
    fn rejects_active_markdown_and_extra_block_fields() {
        for body in [
            "`ok` <at user_id=\"all\">all</at>",
            "`ok` ![pic](img_fake)",
            "`ok` [link](javascript:example)",
            "`ok` https://example.invalid",
            "`ok` WWW.example.invalid",
            "`ok` &lt;at&gt;",
            "`ok`\n# heading",
            "| A | B |\n| --- | --- |\n| 1 | @all |",
            "| A | B |\n| --- | --- |\n| 1 |",
            "| A | B |\n| --- | --- |",
            "`unfinished",
        ] {
            assert!(encode(&message(json!({"tag":"md","text":body}))).is_none());
        }
        for block in [
            json!({"tag":"md","text":"`name`","href":"file:///example"}),
            json!({"tag":"code_block","text":"abc","language":"<at>"}),
            json!({"tag":"code_block","text":"abc","style":["bold"]}),
            json!({"tag":"code_block","text":"abc","language":"go","href":"test"}),
            json!({"tag":"code_block","text":""}),
        ] {
            assert!(encode(&message(block)).is_none());
        }
    }

    #[test]
    fn never_sends_a_partial_or_extended_post() {
        for tag in ["at", "a", "md", "img", "media", "emotion"] {
            let post = json!({"zh_cn":{"content":[[{"tag":"text","text":"保留"}],[{"tag":tag,"text":"非法"}]]}});
            assert_eq!(select(None, Some(&post)), (None, None));
        }
        for part in [
            json!({"tag":"text","text":"x","href":"https://example.invalid"}),
            json!({"tag":"text","text":"x","style":null}),
            json!({"tag":"text","text":"x","style":["underline"]}),
            json!({"tag":"text","text":"x","style":["italic","italic"]}),
            json!({"tag":"text","text":123}),
            json!({"tag":"text","text":""}),
        ] {
            assert!(encode(&message(part)).is_none());
        }
        for post in [
            json!({"zh_cn":{"content":[]}}),
            json!({"zh_cn":{"content":[[]]}}),
            json!({"zh_cn":{"content":[[{"tag":"text","text":"x"}]],"title":"title"}}),
            json!({"zh_cn":{"content":[[{"tag":"text","text":"x"}]]},"en_us":{}}),
        ] {
            assert!(encode(&post).is_none());
        }
    }

    #[test]
    fn plain_fallback_preserves_text_and_escapes_up_to_the_scalar_limit() {
        let fallback = "原文🙂\"\\\n".repeat(800);
        let post = message(json!({"tag":"text","text":"结果","style":["bold"]}));
        let (_, encoded) = select(None, Some(&post));
        assert_eq!(body(encoded.as_deref(), &fallback).0, "post");
        let (_, conflict) = select(Some(&json!({})), Some(&post));
        let (kind, payload) = body(conflict.as_deref(), &fallback);
        assert_eq!(kind, "text");
        assert_eq!(
            serde_json::from_str::<Value>(&payload).unwrap()["text"],
            fallback
        );
        let boundary = format!("{}🙂", "字".repeat(4999));
        for input in [boundary.clone(), format!("{boundary}多余文字")] {
            let (_, payload) = body(None, &input);
            assert_eq!(
                serde_json::from_str::<Value>(&payload).unwrap()["text"],
                boundary
            );
        }
    }

    #[test]
    fn checks_wire_size_and_only_retries_unambiguous_rejections() {
        for text in ["图".repeat(10_000), "\"".repeat(8_000)] {
            assert!(encode(&message(json!({"tag":"text","text":text}))).is_none());
        }
        for code in [230001, 230025, 230054, 99992402] {
            assert!(rejected(&format!("飞书接口错误 {code}，请核对凭证")));
        }
        for code in [230020, 230022, 230028, 230049, 99991663, 2300010] {
            assert!(!rejected(&format!("飞书接口错误 {code}，请核对凭证")));
        }
        assert!(!rejected("飞书网络请求失败，请检查网络"));
    }
}
