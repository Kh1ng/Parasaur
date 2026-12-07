pub(in crate::dispatch) fn timestamp() -> String {
    let seconds: u64 = crate::clock::now_utc()
        .unix_timestamp()
        .try_into()
        .unwrap_or_default();
    format!("{seconds}-{}", uuid::Uuid::new_v4().simple())
}
