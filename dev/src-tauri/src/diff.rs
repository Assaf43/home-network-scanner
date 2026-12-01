use std::collections::BTreeSet;

/// Compares two MAC lists. Returns `(joined, left)`, each sorted and de-duplicated:
/// `joined` are in `curr` but not in `prev`, `left` are in `prev` but not in `curr`.
pub fn diff_macs(prev: &[String], curr: &[String]) -> (Vec<String>, Vec<String>) {
    let prev: BTreeSet<&String> = prev.iter().collect();
    let curr: BTreeSet<&String> = curr.iter().collect();
    let joined = curr.difference(&prev).map(|m| (*m).clone()).collect();
    let left = prev.difference(&curr).map(|m| (*m).clone()).collect();
    (joined, left)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_reports_joined_and_left() {
        let (j, l) = diff_macs(&["A".into(), "B".into()], &["B".into(), "C".into()]);
        assert_eq!((j, l), (vec!["C".to_string()], vec!["A".to_string()]));
    }
}
