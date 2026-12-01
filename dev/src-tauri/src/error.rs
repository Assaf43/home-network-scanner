use std::fmt;

/// Failures while scanning the network.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScanError {
    NoNetwork,
    Os(String),
}

impl fmt::Display for ScanError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ScanError::NoNetwork => write!(f, "NO_NETWORK"),
            ScanError::Os(msg) => write!(f, "OS: {msg}"),
        }
    }
}

impl std::error::Error for ScanError {}

/// Failures while reading or writing the local store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoreError {
    Sql(String),
    NotFound,
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StoreError::Sql(msg) => write!(f, "SQL: {msg}"),
            StoreError::NotFound => write!(f, "NOT_FOUND"),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        StoreError::Sql(e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_error_display_strings_are_pinned() {
        assert_eq!(ScanError::NoNetwork.to_string(), "NO_NETWORK");
        assert_eq!(ScanError::Os("boom".into()).to_string(), "OS: boom");
    }
}
