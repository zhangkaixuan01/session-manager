/// Streaming UTF-8 decoder that carries trailing 1..=3 byte incomplete multi-byte sequences
/// across PTY read chunks while replacing interior malformed byte sequences with U+FFFD.
pub(super) fn decode_utf8_streaming(batch: &[u8], carry: &mut Vec<u8>) -> String {
    if carry.is_empty() {
        if let Ok(valid) = std::str::from_utf8(batch) {
            return valid.to_owned();
        }
    }

    let combined_storage: Vec<u8>;
    let mut input: &[u8] = if carry.is_empty() {
        batch
    } else {
        let mut buf = Vec::with_capacity(carry.len() + batch.len());
        buf.extend_from_slice(carry);
        carry.clear();
        buf.extend_from_slice(batch);
        combined_storage = buf;
        &combined_storage
    };

    let mut out = String::with_capacity(input.len());
    loop {
        match std::str::from_utf8(input) {
            Ok(valid) => {
                out.push_str(valid);
                break;
            }
            Err(err) => {
                let (valid, after_valid) = input.split_at(err.valid_up_to());
                if let Ok(valid_str) = std::str::from_utf8(valid) {
                    out.push_str(valid_str);
                }
                match err.error_len() {
                    Some(invalid_len) => {
                        out.push('\u{FFFD}');
                        input = &after_valid[invalid_len..];
                    }
                    None => {
                        carry.extend_from_slice(after_valid);
                        break;
                    }
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::decode_utf8_streaming;

    #[test]
    fn decode_utf8_streaming_carries_split_cjk_and_emoji_across_chunks() {
        let sample = "PS D:\\codes> 你好世界 🚀 轻量分屏终端\r\n";
        let bytes = sample.as_bytes();

        for step in 1..=5 {
            let mut carry = Vec::new();
            let mut out = String::new();
            for chunk in bytes.chunks(step) {
                out.push_str(&decode_utf8_streaming(chunk, &mut carry));
            }
            assert!(carry.is_empty(), "step={step} left trailing carry");
            assert_eq!(out, sample, "step={step} mismatch");
        }
    }

    #[test]
    fn decode_utf8_streaming_handles_interior_invalid_byte_plus_trailing_split_cjk() {
        let cjk = "轻".as_bytes(); // 3 bytes: E8 BD BB
        let mut chunk1 = vec![b'A', 0xFF, b'B'];
        chunk1.extend_from_slice(&cjk[..2]);
        let chunk2 = &cjk[2..];

        let mut carry = Vec::new();
        let part1 = decode_utf8_streaming(&chunk1, &mut carry);
        assert_eq!(part1, "A\u{FFFD}B");
        assert_eq!(carry, &cjk[..2]);

        let part2 = decode_utf8_streaming(chunk2, &mut carry);
        assert_eq!(part2, "轻");
        assert!(carry.is_empty());
    }
}
