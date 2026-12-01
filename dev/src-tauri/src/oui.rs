use std::collections::HashMap;

use crate::model::MacAddr;

/// True when the locally-administered bit (bit 1 of the first octet) is set,
/// which phones use for per-network random MAC addresses.
pub fn is_randomized(mac: &MacAddr) -> bool {
    mac.0[0] & 0x02 != 0
}

/// Maps the first three octets of a MAC (the OUI) to a vendor name.
pub struct OuiDb {
    vendors: HashMap<[u8; 3], String>,
}

impl OuiDb {
    /// Builds the table from the IEEE MA-L CSV. Columns are found by header
    /// name; rows whose assignment is not 6 hex digits are skipped.
    pub fn from_csv(text: &str) -> OuiDb {
        let mut vendors = HashMap::new();
        let mut lines = text.lines();
        let Some(header) = lines.next() else {
            return OuiDb { vendors };
        };
        let header = split_csv_line(header.trim_start_matches('\u{feff}'));
        let col = |name: &str| header.iter().position(|h| h.trim() == name);
        let (Some(a), Some(o)) = (col("Assignment"), col("Organization Name")) else {
            return OuiDb { vendors };
        };
        for line in lines {
            let fields = split_csv_line(line);
            let (Some(assignment), Some(org)) = (fields.get(a), fields.get(o)) else {
                continue;
            };
            if let Some(key) = parse_assignment(assignment.trim()) {
                vendors.insert(key, org.trim().to_string());
            }
        }
        OuiDb { vendors }
    }

    /// Vendor for the MAC, or `None` if unknown or the MAC is randomized.
    pub fn vendor(&self, mac: &MacAddr) -> Option<&str> {
        if is_randomized(mac) {
            return None;
        }
        self.vendors
            .get(&[mac.0[0], mac.0[1], mac.0[2]])
            .map(String::as_str)
    }

    pub fn len(&self) -> usize {
        self.vendors.len()
    }

    pub fn is_empty(&self) -> bool {
        self.vendors.is_empty()
    }
}

fn parse_assignment(s: &str) -> Option<[u8; 3]> {
    if s.len() != 6 || !s.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let byte = |i: usize| u8::from_str_radix(&s[i..i + 2], 16).ok();
    Some([byte(0)?, byte(2)?, byte(4)?])
}

/// Splits one CSV line, honouring quoted fields with commas and `""` escapes.
fn split_csv_line(line: &str) -> Vec<String> {
    let mut fields = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' if in_quotes && chars.peek() == Some(&'"') => {
                cur.push('"');
                chars.next();
            }
            '"' => in_quotes = !in_quotes,
            ',' if !in_quotes => fields.push(std::mem::take(&mut cur)),
            _ => cur.push(c),
        }
    }
    fields.push(cur);
    fields
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn randomized_bit_is_detected() {
        assert!(is_randomized(&"DA:A1:19:00:00:01".parse().unwrap())); // locally administered
        assert!(!is_randomized(&"A8:12:34:01:02:03".parse().unwrap()));
    }

    #[test]
    fn vendor_lookup_uses_first_three_octets() {
        let db = OuiDb::from_csv("Registry,Assignment,Organization Name,Organization Address\nMA-L,A81234,Example Gadgets Inc.,x\n");
        assert_eq!(db.vendor(&"A8:12:34:01:02:03".parse().unwrap()), Some("Example Gadgets Inc."));
        assert_eq!(db.vendor(&"00:00:00:01:02:03".parse().unwrap()), None);
    }

    #[test]
    fn randomized_mac_never_gets_a_vendor() {
        let db = OuiDb::from_csv("Registry,Assignment,Organization Name,Organization Address\nMA-L,DAA119,Fake Corp,x\n");
        assert_eq!(db.vendor(&"DA:A1:19:00:00:01".parse().unwrap()), None);
    }

    #[test]
    fn quoted_fields_bad_rows_and_empty_input() {
        let db = OuiDb::from_csv("Registry,Assignment,Organization Name,Organization Address\nMA-L,A81234,\"  Acme, \"\"Inc\"\" \",x\nMA-L,XYZ,Bad,x\nMA-L,A4\nMA-L,A8123,Short,x\n");
        assert_eq!(db.vendor(&"A8:12:34:01:02:03".parse().unwrap()), Some("Acme, \"Inc\""));
        assert_eq!(db.len(), 1);
        let empty = OuiDb::from_csv("");
        assert!(empty.is_empty());
    }
}
