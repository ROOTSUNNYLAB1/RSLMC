import { useEffect, useState } from "react";
import {
  Boxes, Check, Copy, RefreshCw, RotateCcw, ShieldCheck, Terminal,
} from "lucide-react";
import { Banner, Button, Card, InfoList, Input, Pill } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { useSession, useToast } from "../lib/app";

/*
 * Platform diagnostics, in one place.
 *
 * The Docker report and the resource-enforcement matrix used to be printed wherever the panel happened
 * to notice them: the creation wizard carried the panel's uid, its groups, the socket mode, the
 * namespace and a raw CLI error; every server page carried a "Partly enforced (hover)" line; the
 * dashboard carried an "advisory" pill. To an operator with a working server that is noise, and it
 * reads as the panel apologising for itself.
 *
 * It is genuinely useful information, though — for exactly one audience: an administrator debugging
 * "Docker works in my shell but not in the panel". So it lives here, behind `system.manage`, and
 * nowhere else.
 */

interface DockerEvidence { command: string; exitCode: number; stderr: string }

interface DockerAccess {
  user: string;
  uid: number | null;
  elevated: boolean;
  groups: string[];
  endpoint: string;
  endpointSource: string;
  socketExists: boolean;
  socketMode: string | null;
  socketGroup: string | null;
  groupMissing: boolean;
  inContainer: boolean;
  environment: {
    platform: string;
    path: string;
    dockerHost: string | null;
    dockerContext: string | null;
    binEnv: string | null;
    cliContext: string | null;
  };
  binaries: { path: string; exists: boolean }[];
  evidence: DockerEvidence | null;
  hints: string[];
}

interface DockerInfo {
  available: boolean;
  version: string | null;
  storageDriver: string | null;
  cgroupVersion: string | null;
  diskQuota: boolean;
  reason: string | null;
  access?: DockerAccess | null;
}

interface DockerConfig { host: string | null; bin: string | null }

export function PlatformDiagnostics() {
  const toast = useToast();
  const { can } = useSession();
  const [docker, setDocker] = useState<DockerInfo | null>(null);
  const [config, setConfig] = useState<DockerConfig>({ host: null, bin: null });
  const [loading, setLoading] = useState(true);
  const [endpointDraft, setEndpointDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const result = await api.get<{ docker: DockerInfo; config: DockerConfig; effectiveEndpoint?: string }>("/api/panel/docker");
      setDocker(result.docker);
      setConfig(result.config);
      setEndpointDraft((current) => current || result.docker.access?.endpoint || result.effectiveEndpoint || "");
    } catch (caught) {
      setDocker({
        available: false, version: null, storageDriver: null, cgroupVersion: null,
        diskQuota: false, reason: errorMessage(caught),
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const saveEndpoint = async (host: string) => {
    setSaving(true); setNote(null);
    try {
      const result = await api.post<{ docker: DockerInfo; config: DockerConfig }>("/api/panel/docker/config", { host });
      setDocker(result.docker);
      setConfig(result.config);
      toast.success("Docker endpoint saved", `${host} reached the daemon.`);
    } catch (caught) {
      setNote(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  };

  const resetEndpoint = async () => {
    setSaving(true); setNote(null);
    try {
      const result = await api.delete<{ docker: DockerInfo; config: DockerConfig }>("/api/panel/docker/config");
      setDocker(result.docker);
      setConfig(result.config);
      setEndpointDraft(result.docker.access?.endpoint ?? "");
      toast.success("Endpoint override cleared", "The panel is back on the default socket.");
    } catch (caught) {
      setNote(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  };

  const copyCommand = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { setCopied(false); }
  };

  const access = docker?.access ?? null;
  const blocked = docker !== null && !docker.available;

  return (
    <Card title="Docker runtime" icon={<Boxes size={12} />} bodyClass="tight">
      <InfoList
        rows={[
          {
            key: "Status",
            value: loading
              ? <Pill tone="neutral">checking…</Pill>
              : docker?.available
                ? <Pill tone="green" dot>{docker.version ?? "available"}</Pill>
                : <Pill tone="amber">not available</Pill>,
          },
          { key: "Endpoint", value: <span className="mono text-xs">{access?.endpoint ?? "—"}{access ? <span className="faint"> from {access.endpointSource}</span> : null}</span> },
          { key: "Storage driver", value: docker?.storageDriver ?? "—" },
          { key: "cgroup", value: docker?.cgroupVersion ?? "—" },
          { key: "Per-container disk quota", value: docker?.diskQuota ? "enforceable" : "not enforceable on this driver" },
          ...(access ? [
            {
              key: "Panel account",
              value: (
                <span className="mono text-xs">
                  {access.user}{access.uid !== null ? ` (uid ${access.uid})` : ""}
                  {access.elevated ? " · privileged" : ""}
                </span>
              ),
            },
            ...(access.elevated ? [] : [{ key: "Its groups", value: <span className="mono text-xs">{access.groups.join(", ") || "—"}</span> }]),
            {
              key: "Socket",
              value: (
                <span className="mono text-xs">
                  {access.socketExists
                    ? `${access.socketMode ?? ""}${access.socketGroup ? ` · group ${access.socketGroup}` : ""}`
                    : "not found at that path"}
                </span>
              ),
            },
            { key: "Namespace", value: access.inContainer ? "inside a container" : "the host itself" },
          ] : []),
        ]}
      />

      {blocked ? (
        <div style={{ padding: "10px 14px", borderTop: "1px solid var(--border)", display: "grid", gap: 8 }}>
          <Banner tone="warning" title="Docker is not usable from this panel">
            {docker?.reason ?? access?.hints?.[0] ?? "The daemon did not answer."}
          </Banner>
          {(access?.hints?.length ?? 0) > 0 ? (
            <div className="stack" style={{ gap: 6 }}>
              {access!.hints.map((hint, index) => (
                <div className="text-xs faint" key={hint} style={{ lineHeight: 1.6 }}>
                  <span className="mono">{index + 1}.</span>{" "}
                  {hint.split(/(`[^`]+`|RSLMC_[A-Z_]+=[^ ]+)/).map((part, partIndex) => (
                    part.startsWith("`") || part.startsWith("RSLMC_")
                      ? <span className="mono" key={partIndex}>{part.replace(/`/g, "")}</span>
                      : <span key={partIndex}>{part}</span>
                  ))}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* The raw command and its output: untranslated on purpose, this is the evidence. */}
      {access?.evidence ? (
        <div style={{ padding: "0 14px 12px" }}>
          <div className="row" style={{ gap: 8, marginBottom: 6 }}>
            <Terminal size={12} className="faint" />
            <span className="mono text-xs">{access.evidence.command}</span>
            <span className="spacer" />
            <Pill tone={access.evidence.exitCode === 0 ? "amber" : "red"}>exit {access.evidence.exitCode}</Pill>
            <Button variant="ghost" icon={copied ? <Check size={11} /> : <Copy size={11} />} onClick={() => void copyCommand(access.evidence!.command)}>
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          {access.evidence.stderr ? <pre className="docker-evidence-out">{access.evidence.stderr}</pre> : null}
        </div>
      ) : null}

      <div style={{ padding: "10px 14px", borderTop: "1px solid var(--border)", display: "grid", gap: 8 }}>
        <div className="row" style={{ gap: 8 }}>
          <span className="text-xs faint">Docker endpoint</span>
          {config.host ? <Pill tone="blue">override saved</Pill> : null}
          <span className="spacer" />
          <Button variant="ghost" icon={<RefreshCw size={12} />} onClick={() => void load()} disabled={loading}>
            Check again
          </Button>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <Input
            value={endpointDraft}
            onChange={(event) => setEndpointDraft(event.target.value)}
            placeholder="unix:///var/run/docker.sock · tcp://host:2376 · context name"
            spellCheck={false}
            aria-label="Docker endpoint"
            disabled={!can("system.manage")}
          />
          <Button
            loading={saving}
            className="shrink-0"
            onClick={() => void saveEndpoint(endpointDraft.trim())}
            disabled={!endpointDraft.trim() || !can("system.manage")}
          >
            Test &amp; save
          </Button>
          {config.host ? (
            <Button variant="ghost" icon={<RotateCcw size={12} />} onClick={() => void resetEndpoint()} disabled={saving}>
              Reset
            </Button>
          ) : null}
        </div>
        <span className="text-xs faint">
          Saved only if the daemon answers through it. Stored in the panel's database, so it survives
          restarts and needs no <span className="mono">.env</span> edit. Standalone servers are unaffected.
        </span>
        {note ? <Banner tone="error" title="Not saved">{note}</Banner> : null}
      </div>
    </Card>
  );
}

/*
 * What the host can actually enforce, stated once for the whole panel. Every per-server page used to
 * repeat a condensed version of this ("Partly enforced (hover)", "advisory", "cgroup attached"), which
 * is the same fact said in five places and a nag in all of them.
 */
export function EnforcementMatrix({
  enforcement, cgroups, onInstalled,
}: {
  enforcement: { memory: { level: string; mechanism: string; note: string }; cpu: { level: string; mechanism: string }; disk: { level: string; mechanism: string } };
  cgroups: { version: number | null; privileged: boolean; helperInstalled: boolean };
  onInstalled: () => void | Promise<void>;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <Card title="Resource enforcement" icon={<ShieldCheck size={12} />} bodyClass="tight">
      <InfoList
        rows={[
          { key: "Memory", value: <Pill tone={enforcement.memory.level === "enforced" ? "green" : "amber"}>{enforcement.memory.level} — {enforcement.memory.mechanism}</Pill> },
          { key: "CPU", value: <Pill tone={enforcement.cpu.level === "enforced" ? "green" : "amber"}>{enforcement.cpu.level} — {enforcement.cpu.mechanism}</Pill> },
          { key: "Disk", value: <Pill tone={enforcement.disk.level === "enforced" ? "green" : "amber"}>{enforcement.disk.level} — {enforcement.disk.mechanism}</Pill> },
          { key: "cgroup v2", value: cgroups.version === 2 ? "detected" : "not detected" },
          { key: "Helper installed", value: cgroups.helperInstalled ? "yes" : "no" },
        ]}
      />
      <div style={{ padding: "10px 14px", borderTop: "1px solid var(--border)" }}>
        <div className="text-xs faint" style={{ lineHeight: 1.6 }}>{enforcement.memory.note}</div>
        {cgroups.version === 2 && !cgroups.privileged ? (
          <Button
            size="sm"
            style={{ marginTop: 8 }}
            loading={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const result = await api.post<{ ok: boolean; message: string }>("/api/system/cgroups/install");
                if (result.ok) toast.success("Helper installed", result.message);
                else toast.error("Could not install helper", result.message);
                await onInstalled();
              } catch (err) {
                toast.fromError(err, "Could not install the cgroup helper");
              } finally {
                setBusy(false);
              }
            }}
          >
            Install privileged cgroup helper
          </Button>
        ) : null}
      </div>
    </Card>
  );
}
