//! 只接受 GET 的单个 bytes 区间。语法无效忽略；文件存在但没有交集才返回 416。
use axum::http::{
    header::{IF_RANGE, RANGE},
    HeaderMap, Method,
};

#[derive(Clone, Copy)]
pub(super) enum ByteRange {
    From(u64, u64),
    Suffix(u64),
}

// 十进制没有位数上限。超出 u64 的位置一定在 EOF 之外，长度则覆盖全文件。
fn number(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(s.parse().unwrap_or(u64::MAX))
}

impl ByteRange {
    pub(super) fn parse(method: &Method, headers: &HeaderMap) -> Option<Self> {
        if method != Method::GET || headers.contains_key(IF_RANGE) {
            return None;
        }
        let mut values = headers.get_all(RANGE).iter();
        let value = values.next()?.to_str().ok()?;
        if values.next().is_some() {
            return None;
        }
        let (unit, spec) = value.trim_matches([' ', '\t']).split_once('=')?;
        if !unit.eq_ignore_ascii_case("bytes") {
            return None;
        }
        let (first, last) = spec.split_once('-')?;
        if first.is_empty() {
            return Some(Self::Suffix(number(last)?));
        }
        let start = number(first)?;
        if last.is_empty() {
            return Some(Self::From(start, u64::MAX));
        }
        let end = number(last)?;
        // 即使两端都溢出也要识别倒序（无效 Range，不是 416）。
        let a = first.trim_start_matches('0');
        let b = last.trim_start_matches('0');
        ((a.len(), a) <= (b.len(), b)).then_some(Self::From(start, end))
    }

    /// 转为闭区间；None 表示不可满足。
    pub(super) fn resolve(self, len: u64) -> Option<(u64, u64)> {
        let last = len.checked_sub(1)?;
        match self {
            Self::From(start, end) if start < len => Some((start, end.min(last))),
            Self::Suffix(n) if n > 0 => Some((len.saturating_sub(n), last)),
            _ => None,
        }
    }
}
