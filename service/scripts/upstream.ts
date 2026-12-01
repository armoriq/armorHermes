export interface UpstreamFile {
  readonly repo: string;
  readonly ref: string;
  readonly commit: string;
  readonly upstream: string;
  readonly local: string;
  readonly blob: string;
}

const HEADER = ["Repo", "Ref", "Commit", "Upstream", "Local", "Blob"];

function cells(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim().replace(/^`|`$/g, ""));
}

export function parseUpstream(text: string): UpstreamFile[] {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim().startsWith("|") && cells(l).join() === HEADER.join());
  if (start < 0) throw new Error(`UPSTREAM.md has no table with the columns ${HEADER.join(", ")}`);
  const rows: UpstreamFile[] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.trim().startsWith("|")) break;
    const [repo, ref, commit, upstream, local, blob] = cells(line);
    if (!repo || !ref || !commit || !upstream || !local || !blob) throw new Error(`UPSTREAM.md row ${rows.length + 1} needs all ${HEADER.length} cells`);
    rows.push({ repo, ref, commit, upstream, local, blob });
  }
  return rows;
}
