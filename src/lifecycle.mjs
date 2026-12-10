// Lifecycle pass: decide, from the PR's added lines, whether the change starts long-lived work (a goroutine, a ticker,
// a subscription or stream, a listener, a background loop). Such work meets server machinery the diff does not show:
// request middleware and metrics, the shutdown order, the connection pool, behaviour during an outage. Plain code, so a
// PR without any of it pays nothing.
import { isTestFile } from "./effort.mjs";

// [what it is, pattern on an added line]. Language-agnostic where it can be; each names what a reviewer should look for.
const SIGNALS = [
  ["goroutine (go func)", /\bgo\s+(func\b|[\w.]+\()/],
  ["ticker or timer", /\btime\.(NewTicker|Tick|NewTimer|AfterFunc)\(|\bsetInterval\(|\bcontext\.AfterFunc\(/],
  ["background task or thread", /\b(asyncio\.create_task|threading\.Thread|Executors?\.new\w*|new Thread)\(/],
  ["subscription or stream", /\btype\s+Subscription\b|\btext\/event-stream\b|\bnew (EventSource|WebSocket)\(|\.Subscribe\(|\bSubscription(Resolver)?\b/],
  ["listener or watcher", /\b(LISTEN\s+\w|pg_notify|\.Listen\(|\.Watch\(|Watcher\b|Dispatcher\b)/],
  ["endless loop", /^\s*for\s*\{\s*$|^\s*while\s*\(?\s*(true|True|1)\s*\)?\s*[:{]?\s*$/],
];

// files: [{ path, patch }] as the GitHub API returns them. Returns { run, files, signals }.
export function lifecycleSignals(files) {
  const hitFiles = [], seen = new Set();
  for (const f of files ?? []) {
    if (isTestFile(f.path) || /\.(md|mdx|txt|rst|adoc)$/i.test(f.path)) continue;
    const added = String(f.patch ?? "").split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1));
    let hit = false;
    for (const [what, rx] of SIGNALS) if (added.some((l) => rx.test(l))) { seen.add(what); hit = true; }
    if (hit) hitFiles.push(f.path);
  }
  return { run: hitFiles.length > 0, files: hitFiles.slice(0, 30), signals: [...seen] };
}
