use serde_json::Value;
use std::collections::{BTreeSet, HashMap};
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
    pending: Vec<u8>,
    last_id: Option<u64>,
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

            {
                let path = data_dir.join("messages.jsonl");
                let (count, senders, scheduled) = track.room.poll(&path, &aliases);
                if scheduled {
                    events.push("Scheduled prompt dispatched.".into());
                }
                if count > 0 {
                    events.push(format_message_event(count, &senders));
                }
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
                });
            }
        }
        notices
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
            if old_state == "background" || active_for >= SUSTAINED_WORK {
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
    ) -> (usize, BTreeSet<String>, bool) {
        let Ok(file) = File::open(path) else {
            if !self.initialized && !path.exists() {
                self.initialized = true;
            }
            return Default::default();
        };
        let Ok(metadata) = file.metadata() else {
            return Default::default();
        };
        let identity = file_identity(&metadata);
        let len = metadata.len();

        if !self.initialized {
            self.initialized = true;
            self.file_id = identity;
            self.offset = len;
            return Default::default();
        }
        if self.file_id.is_none() {
            self.file_id = identity;
        }
        if identity != self.file_id || len < self.offset {
            self.file_id = identity;
            self.offset = len;
            self.pending.clear();
            self.last_id = None;
            return Default::default();
        }
        if len == self.offset {
            return Default::default();
        }

        let mut file = file;
        if file.seek(SeekFrom::Start(self.offset)).is_err() {
            return Default::default();
        }
        let mut appended = Vec::new();
        if file.read_to_end(&mut appended).is_err() {
            return Default::default();
        }
        self.offset += appended.len() as u64;

        let mut bytes = std::mem::take(&mut self.pending);
        bytes.extend_from_slice(&appended);
        let mut start = 0;
        let mut count = 0;
        let mut scheduled = false;
        let mut senders = BTreeSet::new();
        for end in 0..bytes.len() {
            if bytes[end] != b'\n' {
                continue;
            }
            let line = bytes[start..end]
                .strip_suffix(b"\r")
                .unwrap_or(&bytes[start..end]);
            if let Some((id, sender, kind)) = message_header(line) {
                let fresh = self.last_id.map(|last| id > last).unwrap_or(true);
                self.last_id = Some(self.last_id.map(|last| last.max(id)).unwrap_or(id));
                if fresh && kind == "scheduled" {
                    scheduled = true;
                }
                if fresh && matches!(kind.as_str(), "chat" | "decision") {
                    if let Some(display) = aliases.get(&sender.to_lowercase()) {
                        count += 1;
                        senders.insert(display.clone());
                    }
                }
            }
            start = end + 1;
        }
        self.pending.extend_from_slice(&bytes[start..]);
        (count, senders, scheduled)
    }
}

fn message_header(line: &[u8]) -> Option<(u64, String, String)> {
    let value: Value = serde_json::from_slice(line).ok()?;
    Some((
        value.get("id")?.as_u64()?,
        value.get("sender")?.as_str()?.to_owned(),
        if value["metadata"]["schedule_id"].is_null() {
            value.get("type")?.as_str().unwrap_or("chat").to_owned()
        } else {
            "scheduled".to_owned()
        },
    ))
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
        assert!(!notices[0].body.contains("secret"));
        assert!(monitor
            .update_at(&root, &snapshot, t0 + Duration::from_secs(8))
            .is_empty());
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
}
