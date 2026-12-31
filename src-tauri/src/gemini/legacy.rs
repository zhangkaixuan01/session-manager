//! Legacy .json stores one object with a messages array. Consume one element
//! at a time rather than deserializing a second, full tree of tools and media.
use super::Accumulator;
use crate::model::Result;
use serde::de::{DeserializeSeed, Deserializer, Error, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::Value;
use std::{fmt, fs::File, io::BufReader, path::Path};

struct Conversation<'a> {
    acc: &'a mut Accumulator,
    check: &'a dyn Fn() -> Result<()>,
}

impl<'de> DeserializeSeed<'de> for &mut Conversation<'_> {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, de: D) -> std::result::Result<(), D::Error> {
        de.deserialize_seq(self)
    }
}

impl<'de> Visitor<'de> for &mut Conversation<'_> {
    type Value = ();
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("Gemini 历史消息")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> std::result::Result<(), M::Error> {
        let mut meta = serde_json::Map::new();
        while let Some(key) = map.next_key::<String>()? {
            (self.check)().map_err(M::Error::custom)?;
            match key.as_str() {
                "messages" => map.next_value_seed(&mut *self)?,
                "sessionId" | "projectHash" | "summary" | "startTime" | "lastUpdated" | "kind"
                | "directories" => {
                    meta.insert(key, map.next_value::<Value>()?);
                }
                _ => {
                    map.next_value::<IgnoredAny>()?;
                }
            }
        }
        let (start, last) = (self.acc.start_time, self.acc.last_updated);
        self.acc
            .observe(&Value::Object(meta))
            .map_err(M::Error::custom)?;
        self.acc.start_time = self.acc.start_time.into_iter().chain(start).min();
        self.acc.last_updated = self.acc.last_updated.into_iter().chain(last).max();
        Ok(())
    }

    fn visit_seq<S: SeqAccess<'de>>(self, mut seq: S) -> std::result::Result<(), S::Error> {
        while let Some(message) = seq.next_element::<Value>()? {
            (self.check)().map_err(S::Error::custom)?;
            self.acc.observe(&message).map_err(S::Error::custom)?;
        }
        Ok(())
    }
}

impl Accumulator {
    pub(crate) fn load_legacy(
        &mut self,
        path: &Path,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<()> {
        let reader = BufReader::new(File::open(path).map_err(|e| e.to_string())?);
        let mut de = serde_json::Deserializer::from_reader(reader);
        de.deserialize_map(&mut Conversation { acc: self, check })
            .and_then(|_| de.end())
            .map_err(|e| e.to_string())
    }
}
