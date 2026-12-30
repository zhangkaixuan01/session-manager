// A remote excerpt can be paged in the paired chat. Keep the ending of long
// responses (often the conclusion), never accumulate an unbounded transcript.
pub(crate) const REPLY_BYTES: usize = 64 * 1024;
pub(crate) fn bounded_reply(body: &str, limit: usize) -> String {
    if body.len() <= limit {
        return body.to_owned();
    }
    let mut left = limit / 2 - 32;
    let mut right = body.len() - left;
    while !body.is_char_boundary(left) {
        left -= 1;
    }
    while !body.is_char_boundary(right) {
        right += 1;
    }
    format!(
        "{}\n[中间部分超出长度上限]\n{}",
        &body[..left],
        &body[right..]
    )
}
