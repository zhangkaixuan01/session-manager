//! App bot post messages. Keep the wire grammar deliberately smaller than
//! Feishu's rich text grammar: only text spans, no interactive elements.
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

fn encode(post: &Value) -> Option<String> {
    let locale = post.get("zh_cn")?;
    let lines = locale.get("content")?.as_array()?;
    if post.as_object()?.len() != 1 || locale.as_object()?.len() != 1 || lines.is_empty() {
        return None;
    }
    for line in lines {
        let parts = line.as_array()?;
        if parts.is_empty() || !parts.iter().all(span) {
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
    fn accepts_only_native_text_with_optional_bold_and_italic() {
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
    fn never_sends_a_partial_or_extended_post() {
        for tag in ["at", "a", "md", "img", "media", "emotion", "code_block"] {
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
