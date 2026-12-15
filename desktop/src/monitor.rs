use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path};
use std::time::{Duration, Instant};

const STATUS_STABLE: Duration = Duration::from_secs(8);
const IDLE_STABLE: Duration = Duration::from_secs(12);
const SUSTAINED_WORK: Duration = Duration::from_secs(30);
const OBSERVATION_GAP: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Notice {
    pub project: String,
    pub title: String,
    pub body: String,
    pub messages: usize,
    pub sender: Option<String>,
    pub channel: Option<String>,
}

#[derive(Default)]
pub struct Monitor {
    projects: HashMap<String, ProjectTrack>,
}

#[derive(Default)]
struct ProjectTrack {
    room: RoomCursor,
    agents: HashMap<String, AgentTrack>,
}

#[derive(Default)]
struct RoomCursor {
    initialized: bool,
    file_id: Option<(u64, u64)>,
    offset: u64,
    last_id: Option<u64>,
    read_through: BTreeMap<String, u64>,
    unread: BTreeMap<String, BTreeSet<u64>>,
}

#[derive(Default)]
struct MessageBatch {
    count: usize,
    senders: BTreeSet<String>,
    channels: BTreeSet<String>,
    display_senders: BTreeSet<String>,
    scheduled: bool,
}

struct LogMessage {
    id: u64,
    sender: Option<String>,
    channel: String,
    kind: String,
}

struct AgentTrack {
    observed: String,
    stable: String,
    observed_at: Instant,
    last_seen: Instant,
    active_since: Option<Instant>,
    idle_notice_due: Option<Instant>,
}

impl AgentTrack {
    fn new(state: &str, now: Instant) -> Self {
        Self {
            observed: state.to_owned(),
            stable: state.to_owned(),
            observed_at: now,
            last_seen: now,
            active_since: is_active(state).then_some(now),
            idle_notice_due: None,
        }
    }
}

impl Monitor {
    /// Compare the current project snapshot and message logs with the prior poll.
    pub fn update(&mut self, root: &Path, snapshot: &Value) -> Vec<Notice> {
        self.update_at(root, snapshot, Instant::now())
    }

    fn update_at(&mut self, root: &Path, snapshot: &Value, now: Instant) -> Vec<Notice> {
        let Some(projects) = snapshot.get("projects").and_then(Value::as_array) else {
            return Vec::new();
        };

        let mut notices = Vec::new();
        for project in projects {
            let Some(id) = project.get("id").and_then(Value::as_str) else {
                continue;
            };
            if id.is_empty() || !safe_project_id(id) {
                continue;
            }

            let mut events = Vec::new();
            let title = project["title"].as_str().unwrap_or(id).to_owned();
            let data_dir = root.join(id).join("data");
            let aliases = agent_aliases(project.get("agents"));
            let running = project
                .get("running")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let track = self.projects.entry(id.to_owned()).or_default();

            let path = data_dir.join("messages.jsonl");
            let username = project_username(&data_dir);
            let message_batch = track.room.poll(&path, &aliases, &username);
            if message_batch.scheduled {
                events.push("Scheduled prompt dispatched.".into());
            }
            if message_batch.count > 0 {
                events.push(format_message_event(
                    message_batch.count,
                    &message_batch.display_senders,
                ));
            }

            if let Some(agents) = project.get("agents").and_then(Value::as_array) {
                for agent in agents {
                    let Some(name) = agent
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|n| !n.is_empty())
                    else {
                        continue;
                    };
                    let Some(state) = agent.get("state").and_then(Value::as_str) else {
                        continue;
                    };
                    let state = normalize_state(state);
                    let display = agent
                        .get("label")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                        .unwrap_or(name);
                    if let Some(event) = observe_agent(
                        track.agents.entry(name.to_owned()),
                        &state,
                        display,
                        running,
                        now,
                    ) {
                        events.push(event);
                    }
                }
            }

            if !events.is_empty() {
                notices.push(Notice {
                    project: id.to_owned(),
                    title,
                    body: events.join(" "),
                    messages: message_batch.count,
                    sender: (message_batch.senders.len() == 1)
                        .then(|| message_batch.senders.iter().next().cloned())
                        .flatten(),
                    channel: (message_batch.channels.len() == 1)
                        .then(|| message_batch.channels.iter().next().cloned())
                        .flatten(),
                });
            }
        }
        notices
    }

    /// Mark messages through an ID as read for a channel, including messages
    /// which have not yet been observed by the next log poll.
    pub fn read_channel(&mut self, project: &str, channel: &str, through: u64) -> bool {
        let track = self.projects.entry(project.to_owned()).or_default();
        let previous = track.room.unread_count(channel);
        let read_through = track
            .room
            .read_through
            .entry(channel.to_owned())
            .and_modify(|read| *read = (*read).max(through))
            .or_insert(through);
        let cutoff = *read_through;
        if let Some(ids) = track.room.unread.get_mut(channel) {
            ids.retain(|id| *id > cutoff);
            if ids.is_empty() {
                track.room.unread.remove(channel);
            }
        }
        previous != track.room.unread_count(channel)
    }

    /// Return nonzero unread message counts by project and channel.
    pub fn unread(&self) -> BTreeMap<String, BTreeMap<String, usize>> {
        let mut unread = BTreeMap::new();
        for (project, track) in &self.projects {
            let channels = track
                .room
                .unread
                .iter()
                .filter_map(|(channel, ids)| {
                    (!ids.is_empty()).then_some((channel.clone(), ids.len()))
                })
                .collect::<BTreeMap<_, _>>();
            if !channels.is_empty() {
                unread.insert(project.clone(), channels);
            }
        }
        unread
    }
}

fn observe_agent(
    entry: std::collections::hash_map::Entry<'_, String, AgentTrack>,
    state: &str,
    display: &str,
    running: bool,
    now: Instant,
) -> Option<String> {
    let track = match entry {
        std::collections::hash_map::Entry::Vacant(entry) => {
            entry.insert(AgentTrack::new(state, now));
            return None;
        }
        std::collections::hash_map::Entry::Occupied(entry) => {
            let track = entry.into_mut();
            if now
                .checked_duration_since(track.last_seen)
                .unwrap_or_default()
                > OBSERVATION_GAP
            {
                *track = AgentTrack::new(state, now);
                return None;
            }
            track
        }
    };

    let old_state = track.observed.clone();
    if state != old_state {
        track.observed = state.to_owned();
        track.observed_at = now;
        if is_active(state) {
            if !is_active(&old_state) {
                track.active_since = Some(now);
            }
            track.idle_notice_due = None;
        } else if state == "ready" && is_active(&old_state) {
            let active_for = track
                .active_since
                .and_then(|since| now.checked_duration_since(since))
                .unwrap_or_default();
            let background_stable = old_state == "background"
                && now
                    .checked_duration_since(track.observed_at)
                    .unwrap_or_default()
                    >= STATUS_STABLE;
            if background_stable || active_for >= SUSTAINED_WORK {
                track.idle_notice_due = Some(now + IDLE_STABLE);
            } else {
                track.idle_notice_due = None;
            }
        } else if state == "offline" {
            track.stable = "offline".to_owned();
            track.active_since = None;
            track.idle_notice_due = None;
        } else {
            track.idle_notice_due = None;
            if !is_active(state) {
                track.active_since = None;
            }
        }
    }
    track.last_seen = now;

    let stable_for = now
        .checked_duration_since(track.observed_at)
        .unwrap_or_default();
    if (state == "waiting" || state == "error")
        && stable_for >= STATUS_STABLE
        && track.stable != state
    {
        track.stable = state.to_owned();
        if running {
            return Some(if state == "waiting" {
                format!("{display} is waiting for input.")
            } else {
                format!("{display} reported an error.")
            });
        }
    }

    if is_active(state) && stable_for >= STATUS_STABLE {
        track.stable = state.to_owned();
    }

    if state == "ready" && stable_for >= IDLE_STABLE {
        let completed_background = track.idle_notice_due.is_some_and(|due| now >= due);
        track.idle_notice_due = None;
        track.active_since = None;
        track.stable = "ready".to_owned();
        if completed_background && running {
            return Some(format!("{display} returned to idle after activity."));
        }
    }
    None
}

fn normalize_state(state: &str) -> String {
    match state {
        "working" | "background" | "waiting" | "error" | "ready" | "offline" => state.to_owned(),
        _ => "offline".to_owned(),
    }
}

fn is_active(state: &str) -> bool {
    state == "working" || state == "background"
}

fn agent_aliases(agents: Option<&Value>) -> HashMap<String, String> {
    let mut aliases = HashMap::new();
    let Some(agents) = agents.and_then(Value::as_array) else {
        return aliases;
    };
    for agent in agents {
        let display = agent
            .get("label")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .or_else(|| agent.get("name").and_then(Value::as_str))
            .unwrap_or("agent");
        for key in ["name", "base", "label"] {
            if let Some(alias) = agent
                .get(key)
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
            {
                aliases.insert(alias.to_lowercase(), display.to_owned());
            }
        }
    }
    aliases
}

impl RoomCursor {
    fn poll(
        &mut self,
        path: &Path,
        aliases: &HashMap<String, String>,
        username: &str,
    ) -> MessageBatch {
        let mut batch = MessageBatch::default();
        let Ok(mut file) = File::open(path) else {
            if !path.exists() {
                self.initialized = true;
                self.file_id = None;
                self.offset = 0;
                self.unread.clear();
            }
            return batch;
        };
        let Ok(metadata) = file.metadata() else {
            return batch;
        };
        let identity = file_identity(&metadata);
        let len = metadata.len();
        if !self.initialized {
            // Logs are ordered by ID. Baseline only the last complete row on startup.
            let mut window = 4096;
            loop {
                let start = len.saturating_sub(window);
                let Some(bytes) = read_range(&mut file, start, len) else {
                    return batch;
                };
                // A write may be in progress when the app starts. Re-read
                // that partial record rather than losing its first bytes.
                self.offset = match bytes.rsplit(|b| *b == b'\n').next() {
                    Some(tail) if !tail.is_empty() && log_message(tail).is_none() => {
                        len - tail.len() as u64
                    }
                    _ => len,
                };
                if let Some(last) = bytes.rsplit(|b| *b == b'\n').find_map(log_message) {
                    self.last_id = Some(last.id);
                    break;
                }
                if start == 0 {
                    break;
                }
                window *= 2;
            }
            self.initialized = true;
            self.file_id = identity;
            return batch;
        }

        // The server appends messages and atomically replaces the file on edits
        // or deletes. Only a replacement needs to reconcile previously unread IDs.
        let replaced = self.file_id != identity || len < self.offset;
        let start = if replaced { 0 } else { self.offset };
        if !replaced && len == start {
            return batch;
        }
        let Some(bytes) = read_range(&mut file, start, len) else {
            return batch;
        };
        let old_ids: BTreeSet<_> = if replaced {
            std::mem::take(&mut self.unread)
                .into_values()
                .flatten()
                .collect()
        } else {
            BTreeSet::new()
        };
        self.file_id = identity;
        self.offset = start;
        for line in bytes.split_inclusive(|b| *b == b'\n') {
            let Some(message) = log_message(line) else {
                // Retry a partial append at the same offset next poll.
                if line.ends_with(b"\n") {
                    self.offset += line.len() as u64;
                }
                continue;
            };
            self.offset += line.len() as u64;
            let fresh = self.last_id.is_none_or(|last| message.id > last);
            if fresh {
                self.last_id = Some(message.id);
                batch.scheduled |= message.kind == "scheduled";
            }
            if (!fresh && !old_ids.contains(&message.id))
                || !is_agent_message(&message, username)
                || self
                    .read_through
                    .get(&message.channel)
                    .is_some_and(|through| message.id <= *through)
            {
                continue;
            }
            self.unread
                .entry(message.channel.clone())
                .or_default()
                .insert(message.id);
            if fresh {
                let sender = message.sender.unwrap_or_default();
                batch.display_senders.insert(
                    aliases
                        .get(&sender.to_lowercase())
                        .cloned()
                        .unwrap_or_else(|| sender.clone()),
                );
                batch.senders.insert(sender);
                batch.channels.insert(message.channel);
                batch.count += 1;
            }
        }
        batch
    }

    fn unread_count(&self, channel: &str) -> usize {
        self.unread.get(channel).map_or(0, BTreeSet::len)
    }
}

fn read_range(file: &mut File, offset: u64, end: u64) -> Option<Vec<u8>> {
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut bytes = vec![0; (end - offset) as usize];
    file.read_exact(&mut bytes).ok()?;
    Some(bytes)
}

fn project_username(data_dir: &Path) -> String {
    fs::read(data_dir.join("settings.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|settings| settings.get("username")?.as_str().map(str::to_owned))
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "user".to_owned())
        .to_lowercase()
}

fn log_message(line: &[u8]) -> Option<LogMessage> {
    let value: Value = serde_json::from_slice(line).ok()?;
    let id = value.get("id")?.as_u64()?;
    Some(LogMessage {
        id,
        sender: value
            .get("sender")
            .and_then(Value::as_str)
            .map(str::to_owned),
        channel: value
            .get("channel")
            .and_then(Value::as_str)
            .filter(|channel| !channel.is_empty())
            .unwrap_or("general")
            .to_owned(),
        kind: if value["metadata"]["schedule_id"].is_null() {
            value
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("chat")
                .to_owned()
        } else {
            "scheduled".to_owned()
        },
    })
}

fn is_agent_message(message: &LogMessage, username: &str) -> bool {
    if !matches!(message.kind.as_str(), "chat" | "decision") {
        return false;
    }
    let Some(sender) = message.sender.as_deref() else {
        return false;
    };
    let sender = sender.to_lowercase();
    !matches!(sender.as_str(), "user" | "self" | "system") && sender != username
}

fn format_message_event(count: usize, senders: &BTreeSet<String>) -> String {
    let names = senders.iter().cloned().collect::<Vec<_>>().join(", ");
    let noun = if count == 1 { "message" } else { "messages" };
    if names.is_empty() {
        format!("{count} new agent {noun}.")
    } else {
        format!("{count} new agent {noun} from {names}.")
    }
}

fn safe_project_id(id: &str) -> bool {
    let mut components = Path::new(id).components();
    matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none()
}

#[cfg(unix)]
fn file_identity(metadata: &fs::Metadata) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    Some((metadata.dev(), metadata.ino()))
}

#[cfg(not(unix))]
fn file_identity(_: &fs::Metadata) -> Option<(u64, u64)> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn fixture() -> (PathBuf, Value, PathBuf) {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "coagent-monitor-{unique}-{:?}",
            std::thread::current().id()
        ));
        let data = root.join("p1/data");
        fs::create_dir_all(&data).unwrap();
        fs::write(
            root.join("p1/meta.json"),
            format!(
                r#"{{"project_id":"p1","title":"Demo","data_dir":"{}"}}"#,
                data.display()
            ),
        )
        .unwrap();
        let snapshot = serde_json::json!({
            "projects": [{
                "id":"p1", "title":"Demo", "path":"/unused", "port":18301,
                "running":true,
                "agents":[
                    {"name":"worker","base":"claude","label":"Reviewer","state":"working"},
                    {"name":"other","base":"codex","label":"Builder","state":"ready"}
                ]
            }], "providers":[]
        });
        let log = data.join("messages.jsonl");
        (root, snapshot, log)
    }

    #[test]
    fn baselines_history_and_merges_new_agent_messages_without_text() {
        let (root, snapshot, log) = fixture();
        fs::write(
            &log,
            r#"{"id":1,"sender":"worker","type":"chat","channel":"private","text":"old secret"}
"#,
        )
        .unwrap();
        let mut monitor = Monitor::default();
        let t0 = Instant::now();
        assert!(monitor.update_at(&root, &snapshot, t0).is_empty());

        let mut file = OpenOptions::new().append(true).open(&log).unwrap();
        writeln!(
            file,
            r#"{{"id":2,"sender":"worker","type":"chat","channel":"private","text":"secret one"}}"#
        )
        .unwrap();
        writeln!(
            file,
            r#"{{"id":3,"sender":"other","type":"chat","channel":"general","text":"secret two"}}"#
        )
        .unwrap();
        let notices = monitor.update_at(&root, &snapshot, t0 + Duration::from_secs(4));
        assert_eq!(notices.len(), 1);
        assert_eq!(
            notices[0].body,
            "2 new agent messages from Builder, Reviewer."
        );
        assert_eq!(notices[0].messages, 2);
        assert_eq!(notices[0].sender, None);
        assert_eq!(notices[0].channel, None);
        assert!(!notices[0].body.contains("secret"));
        assert_eq!(monitor.unread()["p1"]["private"], 1);
        assert_eq!(monitor.unread()["p1"]["general"], 1);
        assert!(monitor
            .update_at(&root, &snapshot, t0 + Duration::from_secs(8))
            .is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn filters_user_self_system_and_non_chat_but_accepts_unknown_agent() {
        let (root, snapshot, log) = fixture();
        fs::write(&log, "").unwrap();
        fs::write(
            log.parent().unwrap().join("settings.json"),
            r#"{"username":"Me"}"#,
        )
        .unwrap();
        let mut monitor = Monitor::default();
        let t0 = Instant::now();
        monitor.update_at(&root, &snapshot, t0);

        let mut file = OpenOptions::new().append(true).open(&log).unwrap();
        for line in [
            r#"{"id":1,"sender":"worker","type":"chat","channel":"general","text":"private one"}"#,
            r#"{"id":2,"sender":"ghost","type":"decision","channel":"review","text":"private two"}"#,
            r#"{"id":3,"sender":"user","type":"chat","channel":"general"}"#,
            r#"{"id":4,"sender":"Me","type":"chat","channel":"general"}"#,
            r#"{"id":5,"sender":"system","type":"decision","channel":"review"}"#,
            r#"{"id":6,"sender":"ghost","type":"join","channel":"review"}"#,
            r#"{"id":7,"sender":"ghost","type":"chat","channel":"review","text":"private three"}"#,
        ] {
            writeln!(file, "{line}").unwrap();
        }

        let notices = monitor.update_at(&root, &snapshot, t0 + Duration::from_secs(1));
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].messages, 3);
        assert_eq!(notices[0].sender, None);
        assert_eq!(notices[0].channel, None);
        assert_eq!(
            notices[0].body,
            "3 new agent messages from Reviewer, ghost."
        );
        assert!(!notices[0].body.contains("private"));
        assert_eq!(monitor.unread()["p1"]["general"], 1);
        assert_eq!(monitor.unread()["p1"]["review"], 2);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn read_through_before_poll_suppresses_unread_and_clears_counts() {
        let (root, snapshot, log) = fixture();
        fs::write(&log, "").unwrap();
        let mut monitor = Monitor::default();
        let t0 = Instant::now();
        monitor.update_at(&root, &snapshot, t0);

        assert!(!monitor.read_channel("p1", "review", 2));
        fs::write(
            &log,
            r#"{"id":2,"sender":"ghost","type":"chat","channel":"review"}
"#,
        )
        .unwrap();
        assert!(monitor
            .update_at(&root, &snapshot, t0 + Duration::from_secs(1))
            .is_empty());
        assert!(monitor.unread().is_empty());

        let mut file = OpenOptions::new().append(true).open(&log).unwrap();
        writeln!(
            file,
            r#"{{"id":3,"sender":"ghost","type":"chat","channel":"review"}}"#
        )
        .unwrap();
        let notices = monitor.update_at(&root, &snapshot, t0 + Duration::from_secs(2));
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].messages, 1);
        assert_eq!(notices[0].sender.as_deref(), Some("ghost"));
        assert_eq!(notices[0].channel.as_deref(), Some("review"));
        assert_eq!(monitor.unread()["p1"]["review"], 1);
        assert!(monitor.read_channel("p1", "review", 3));
        assert!(monitor.unread().is_empty());
        assert!(!monitor.read_channel("p1", "review", 3));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn atomic_rewrite_reconciles_deleted_unread_and_notifies_appended_ids() {
        let (root, snapshot, log) = fixture();
        fs::write(
            &log,
            r#"{"id":1,"sender":"worker","type":"chat","channel":"general"}
"#,
        )
        .unwrap();
        let mut monitor = Monitor::default();
        let t0 = Instant::now();
        assert!(monitor.update_at(&root, &snapshot, t0).is_empty());

        let mut file = OpenOptions::new().append(true).open(&log).unwrap();
        writeln!(
            file,
            r#"{{"id":2,"sender":"worker","type":"chat","channel":"general"}}"#
        )
        .unwrap();
        assert_eq!(
            monitor.update_at(&root, &snapshot, t0 + Duration::from_secs(1))[0].messages,
            1
        );

        let replacement = log.with_extension("jsonl.new");
        fs::write(
            &replacement,
            concat!(
                r#"{"id":1,"sender":"worker","type":"chat","channel":"general"}"#,
                "\n",
                r#"{"id":2,"sender":"worker","type":"chat","channel":"general"}"#,
                "\n",
                r#"{"id":3,"sender":"ghost","type":"decision","channel":"review"}"#,
                "\n"
            ),
        )
        .unwrap();
        fs::rename(&replacement, &log).unwrap();
        let notices = monitor.update_at(&root, &snapshot, t0 + Duration::from_secs(2));
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].messages, 1);
        assert_eq!(notices[0].sender.as_deref(), Some("ghost"));
        assert_eq!(notices[0].channel.as_deref(), Some("review"));
        assert_eq!(monitor.unread()["p1"]["general"], 1);
        assert_eq!(monitor.unread()["p1"]["review"], 1);

        assert!(monitor
            .update_at(&root, &snapshot, t0 + Duration::from_secs(3))
            .is_empty());
        fs::write(
            &replacement,
            concat!(
                r#"{"id":1,"sender":"worker","type":"chat","channel":"general"}"#,
                "\n",
                r#"{"id":3,"sender":"ghost","type":"decision","channel":"review"}"#,
                "\n"
            ),
        )
        .unwrap();
        fs::rename(&replacement, &log).unwrap();
        assert!(monitor
            .update_at(&root, &snapshot, t0 + Duration::from_secs(4))
            .is_empty());
        assert_eq!(monitor.unread().len(), 1);
        assert_eq!(monitor.unread()["p1"]["review"], 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn resumes_a_partial_record_at_startup_without_replaying_history() {
        let (root, snapshot, log) = fixture();
        fs::write(&log, "{\"id\":1,\"sender\":\"worker\"}\n{\"id\":2,").unwrap();
        let mut monitor = Monitor::default();
        assert!(monitor.update(&root, &snapshot).is_empty());
        let mut file = OpenOptions::new().append(true).open(&log).unwrap();
        file.write_all(b"\"sender\":\"worker\"}\n").unwrap();
        assert_eq!(monitor.update(&root, &snapshot)[0].messages, 1);
        assert!(monitor.update(&root, &snapshot).is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn first_scheduled_message_is_delivered_once() {
        let (root, snapshot, log) = fixture();
        let mut monitor = Monitor::default();
        monitor.update(&root, &snapshot);
        fs::write(
            log,
            "{\"id\":0,\"sender\":\"user\",\"metadata\":{\"schedule_id\":3}}\n",
        )
        .unwrap();
        assert_eq!(
            monitor.update(&root, &snapshot)[0].body,
            "Scheduled prompt dispatched."
        );
        assert!(monitor.update(&root, &snapshot).is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reports_stable_waiting_and_idle_after_background_without_success_claim() {
        let (root, snapshot, _log) = fixture();
        let mut monitor = Monitor::default();
        let t0 = Instant::now();
        monitor.update_at(&root, &snapshot, t0);

        let mut current = snapshot.clone();
        current["projects"][0]["agents"][0]["state"] = Value::String("background".into());
        monitor.update_at(&root, &current, t0 + Duration::from_secs(1));
        monitor.update_at(&root, &current, t0 + Duration::from_secs(17));
        current["projects"][0]["agents"][0]["state"] = Value::String("ready".into());
        assert!(monitor
            .update_at(&root, &current, t0 + Duration::from_secs(32))
            .is_empty());
        assert!(monitor
            .update_at(&root, &current, t0 + Duration::from_secs(43))
            .is_empty());
        let notices = monitor.update_at(&root, &current, t0 + Duration::from_secs(44));
        assert_eq!(notices.len(), 1);
        assert!(notices[0].body.contains("returned to idle"));
        assert!(!notices[0].body.contains("success"));

        current["projects"][0]["agents"][0]["state"] = Value::String("waiting".into());
        assert!(monitor
            .update_at(&root, &current, t0 + Duration::from_secs(45))
            .is_empty());
        let notices = monitor.update_at(&root, &current, t0 + Duration::from_secs(53));
        assert_eq!(notices.len(), 1);
        assert!(notices[0].body.contains("waiting for input"));
        assert!(monitor
            .update_at(&root, &current, t0 + Duration::from_secs(57))
            .is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn brief_background_flap_does_not_schedule_idle_notice() {
        let (root, mut snapshot, _log) = fixture();
        let mut monitor = Monitor::default();
        let t0 = Instant::now();
        monitor.update_at(&root, &snapshot, t0);
        snapshot["projects"][0]["agents"][0]["state"] = Value::String("background".into());
        monitor.update_at(&root, &snapshot, t0 + Duration::from_secs(1));
        monitor.update_at(&root, &snapshot, t0 + Duration::from_secs(9));
        snapshot["projects"][0]["agents"][0]["state"] = Value::String("working".into());
        monitor.update_at(&root, &snapshot, t0 + Duration::from_secs(10));
        snapshot["projects"][0]["agents"][0]["state"] = Value::String("background".into());
        monitor.update_at(&root, &snapshot, t0 + Duration::from_secs(11));
        snapshot["projects"][0]["agents"][0]["state"] = Value::String("ready".into());
        assert!(monitor
            .update_at(&root, &snapshot, t0 + Duration::from_secs(12))
            .is_empty());
        assert!(monitor
            .update_at(&root, &snapshot, t0 + Duration::from_secs(24))
            .is_empty());
        fs::remove_dir_all(root).unwrap();
    }
}
