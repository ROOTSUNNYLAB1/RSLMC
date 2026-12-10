import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpFromLine, ArrowDownUp, ChevronRight, Copy, Download, File, FileCode2, FileText, Folder, FolderOpen, FolderPlus, HardDriveDownload, Pencil, Save, Search, Trash2, Upload, FolderInput, FilePlus2, Link2, MoreVertical, PackageOpen, RotateCw } from "lucide-react";
import type { ServerSummary } from "../../src/shared/types";
import { Banner, Button, Card, ConfirmDialog, EmptyState, Field, Input, Loading, Modal, PageHeader, Pill } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { useSession, useToast } from "../lib/app";
import { formatBytes, formatDateTime } from "../lib/format";

interface FileEntry {
  name: string; path: string; type: "file" | "directory" | "symlink"; size: number;
  modifiedAt: number; mode: string; editable: boolean;
}

export function FilesPage({ server }: { server: ServerSummary }) {
  const { can } = useSession();
  const toast = useToast();
  const [path, setPath] = useState("");
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [searchResults, setSearchResults] = useState<FileEntry[] | null>(null);
  const [editor, setEditor] = useState<{ path: string; content: string; modifiedAt: number; dirty: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [newFolder, setNewFolder] = useState<string | null>(null);
  const [newFile, setNewFile] = useState<string | null>(null);
  const [rename, setRename] = useState<{ path: string; value: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const uploadRef = useRef<HTMLInputElement>(null);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  /*
   * File manager additions that come from actually using it: a folder of 400 plugin jars is unusable
   * without sorting, the only way to open a file used to be a single click on its name (fragile), the
   * per-row buttons were three tiny icons with no labels, and there was no way to drop files in.
   */
  const [sort, setSort] = useState<{ key: "name" | "size" | "modified"; dir: "asc" | "desc" }>({ key: "name", dir: "asc" });
  const [menu, setMenu] = useState<{ x: number; y: number; entry: FileEntry } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [dropNote, setDropNote] = useState<string | null>(null);
  const dragDepth = useRef(0);
  const editable = can("server.files");

  /** Download endpoints authenticate with the session cookie, so a plain link works — no popup. */
  const downloadUrl = (target: string) => `/api/servers/${server.id}/files/download?path=${encodeURIComponent(target)}`;

  const copyDownloadLink = async (target: string) => {
    const url = new URL(downloadUrl(target), window.location.origin).toString();
    try {
      await navigator.clipboard.writeText(url);
      toast.success("Download link copied", "The link works while you are signed in to this panel.");
    } catch {
      // Clipboard API needs a secure context; fall back to a selectable prompt.
      window.prompt("Copy this download link:", url);
    }
  };

  const createFile = async () => {
    const name = (newFile ?? "").trim();
    if (!name) return;
    const target = path ? `${path}/${name}` : name;
    setBusy(true);
    try {
      const result = await api.put<{ size: number; modifiedAt: number }>(`/api/servers/${server.id}/files/content`, { path: target, content: "" });
      toast.success("File created", target);
      setNewFile(null);
      await load();
      setEditor({ path: target, content: "", modifiedAt: result.modifiedAt, dirty: false });
    } catch (err) {
      toast.fromError(err, "Could not create the file");
    } finally {
      setBusy(false);
    }
  };

  const load = async (target = path) => {
    setLoading(true);
    try {
      const result = await api.get<{ path: string; entries: FileEntry[]; parent: string | null }>(`/api/servers/${server.id}/files?path=${encodeURIComponent(target)}`);
      setEntries(result.entries);
      setPath(result.path);
      setError(null);
      setSelected(new Set());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(""); }, [server.id]);

  useEffect(() => {
    if (search.trim().length < 2) { setSearchResults(null); return; }
    const timer = setTimeout(() => {
      api.get<{ data: FileEntry[] }>(`/api/servers/${server.id}/files/search?q=${encodeURIComponent(search.trim())}`)
        .then((result) => setSearchResults(result.data))
        .catch(() => setSearchResults([]));
    }, 260);
    return () => clearTimeout(timer);
  }, [search, server.id]);

  const openEntry = async (entry: FileEntry) => {
    if (entry.type === "directory") { await load(entry.path); return; }
    if (!entry.editable) { toast.info("Binary file", "Download it or use a binary-safe tool — RSLMC only edits text files."); return; }
    try {
      const result = await api.get<{ path: string; content: string; modifiedAt: number }>(`/api/servers/${server.id}/files/content?path=${encodeURIComponent(entry.path)}`);
      setEditor({ path: result.path, content: result.content, modifiedAt: result.modifiedAt, dirty: false });
    } catch (err) {
      toast.fromError(err, "Could not open file");
    }
  };

  const save = async () => {
    if (!editor) return;
    setSaving(true);
    try {
      const saved = await api.put<{ notice?: string | null }>(`/api/servers/${server.id}/files/content`, {
        path: editor.path, content: editor.content, expectedModifiedAt: editor.modifiedAt,
      });
      // The API tells us when it had to keep RSLMC-managed keys (port/address) instead of saving them.
      if (saved?.notice) toast.warn("File saved with changes", saved.notice);
      else toast.success("File saved", editor.path);
      setEditor(null);
      await load();
    } catch (err) {
      toast.fromError(err, "Could not save the file");
    } finally {
      setSaving(false);
    }
  };

  const upload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setBusy(true);
    for (const file of Array.from(files)) {
      setUploadProgress(`Uploading ${file.name}…`);
      const form = new FormData();
      form.set("path", path);
      form.set("file", file);
      form.set("overwrite", "false");
      try {
        await api.upload(`/api/servers/${server.id}/files/upload`, form);
      } catch (err) {
        toast.fromError(err, `Upload failed for ${file.name}`);
      }
    }
    setUploadProgress(null);
    setBusy(false);
    await load();
  };

  const remove = async (paths: string[]) => {
    setBusy(true);
    try {
      const result = await api.post<{ deleted: string[] }>(`/api/servers/${server.id}/files/delete`, { paths });
      toast.success("Deleted", `${result.deleted.length} item(s) removed.`);
      setConfirmDelete(null);
      await load();
    } catch (err) {
      toast.fromError(err, "Could not delete");
    } finally {
      setBusy(false);
    }
  };

  const breadcrumbSegments = useMemo(() => path.split("/").filter(Boolean), [path]);

  /**
   * Folders first, then the chosen key. A file manager that mixes `mods/` in between 900 jar files is
   * technically sorted and practically useless.
   */
  const sorted = useMemo(() => {
    const rows = [...(searchResults ?? entries)];
    const factor = sort.dir === "asc" ? 1 : -1;
    rows.sort((a, b) => {
      const aDir = a.type === "directory" ? 0 : 1;
      const bDir = b.type === "directory" ? 0 : 1;
      if (aDir !== bDir) return aDir - bDir;
      if (sort.key === "size") return (a.size - b.size) * factor;
      if (sort.key === "modified") return (a.modifiedAt - b.modifiedAt) * factor;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }) * factor;
    });
    return rows;
  }, [entries, searchResults, sort]);

  const toggleSort = (key: "name" | "size" | "modified") => {
    setSort((current) => current.key === key
      ? { key, dir: current.dir === "asc" ? "desc" : "asc" }
      : { key, dir: key === "name" ? "asc" : "desc" });
  };

  const renameTo = async (from: string, to: string) => {
    setBusy(true);
    try {
      await api.post(`/api/servers/${server.id}/files/rename`, { from, to });
      toast.success("Renamed", `${from} → ${to}`);
      setRename(null);
      await load();
    } catch (err) { toast.fromError(err, "Could not rename"); }
    finally { setBusy(false); }
  };

  const duplicate = async (entry: FileEntry) => {
    setBusy(true);
    try {
      await api.post(`/api/servers/${server.id}/files/copy`, { from: entry.path, to: `${entry.path}-copy` });
      toast.success("Copied", `${entry.path}-copy`);
      await load();
    } catch (err) { toast.fromError(err, "Could not copy"); }
    finally { setBusy(false); }
  };

  const extract = async (entry: FileEntry) => {
    setBusy(true);
    try {
      const result = await api.post<{ extracted: number }>(`/api/servers/${server.id}/files/extract`, { path: entry.path, destination: path });
      toast.success("Archive extracted", `${result.extracted} entr${result.extracted === 1 ? "y" : "ies"} written here.`);
      await load();
    } catch (err) { toast.fromError(err, "Could not extract the archive"); }
    finally { setBusy(false); }
  };

  const isArchive = (name: string) => /\.(zip|jar|tar|tar\.gz|tgz|gz)$/i.test(name);

  /** Drop anything onto the table: upload into the folder you are looking at. */
  const onDrop = async (event: React.DragEvent) => {
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    if (!editable) return;
    const files = event.dataTransfer?.files;
    if (files && files.length > 0) { await upload(files); return; }
    // Dragging a row onto a folder row moves it.
    const moved = event.dataTransfer?.getData("text/rslmc-path");
    const target = (event.target as HTMLElement)?.closest("[data-folder]")?.getAttribute("data-folder");
    if (moved && target && !moved.startsWith(target + "/") && moved !== target) {
      const name = moved.split("/").pop()!;
      await renameTo(moved, `${target}/${name}`);
    }
  };

  return (
    <>
      <PageHeader
        title="Files"
        icon={<FileCode2 size={19} />}
        subtitle={<>File manager for <strong style={{ color: "var(--text)" }}>{server.name}</strong> · confined to this server's directory</>}
        actions={
          <>
            <input ref={uploadRef} type="file" multiple hidden onChange={(event) => void upload(event.target.files)} />
            <Button icon={<Upload size={14} />} onClick={() => uploadRef.current?.click()} disabled={!editable || busy}>Upload</Button>
            <Button icon={<FilePlus2 size={14} />} onClick={() => setNewFile("")} disabled={!editable}>New file</Button>
            <Button icon={<FolderPlus size={14} />} onClick={() => setNewFolder("")} disabled={!editable}>New folder</Button>
          </>
        }
      />

      {error ? <Banner tone="error" title="Could not read this directory">{error}</Banner> : null}
      {uploadProgress ? <Banner tone="info" title="Upload in progress">{uploadProgress}</Banner> : null}

      <Card bodyClass="tight">
        <div className="file-toolbar">
          <Button size="sm" variant="ghost" icon={<ArrowUpFromLine size={13} />} onClick={() => {
            const parent = breadcrumbSegments.slice(0, -1).join("/");
            void load(parent);
          }} disabled={path === ""}>
            Up
          </Button>
          <div className="breadcrumb-path">
            <button onClick={() => void load("")}>root</button>
            {breadcrumbSegments.map((segment, index) => (
              <span key={index} className="row" style={{ gap: 3 }}>
                <ChevronRight size={10} className="faint" />
                <button onClick={() => void load(breadcrumbSegments.slice(0, index + 1).join("/"))}>{segment}</button>
              </span>
            ))}
          </div>
          <div className="spacer" />
          <div className="row" style={{ gap: 6 }}>
            <Search size={12} className="faint" />
            <input className="input" style={{ height: 26, width: 168 }} placeholder="Search this server…" value={search} onChange={(event) => setSearch(event.target.value)} />
          </div>
          <Button size="sm" variant="ghost" icon={<RotateCw size={12} />} onClick={() => void load()} title="Refresh" />
          {selected.size > 0 ? (
            <>
              <span className="text-xs faint">{selected.size} selected</span>
              <Button size="sm" variant="ghost" icon={<Copy size={12} />} onClick={() => setRename({ path: [...selected][0]!, value: [...selected][0]! })} disabled={selected.size !== 1}>Rename</Button>
              <Button size="sm" variant="danger" icon={<Trash2 size={12} />} onClick={() => setConfirmDelete([...selected])}>Delete</Button>
            </>
          ) : (
            <a
              className="btn btn-sm btn-ghost"
              href={`/api/servers/${server.id}/files/archive?path=${encodeURIComponent(path)}`}
              download
              title="Download this folder as a .tar.gz archive"
            >
              <HardDriveDownload size={12} /> Download folder
            </a>
          )}
        </div>

        {/*
          The drop zone is the whole table, not a separate box: dragging a file over a file manager and
          having nothing happen is the single most common "this panel is broken" moment.
        */}
        <div
          className={`file-drop ${dragging ? "on" : ""}`}
          onDragEnter={(event) => { event.preventDefault(); dragDepth.current += 1; if (editable) setDragging(true); }}
          onDragOver={(event) => { event.preventDefault(); }}
          onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragging(false); }}
          onDrop={(event) => void onDrop(event)}
        >
          {dragging ? (
            <div className="file-drop-overlay">
              <Upload size={20} />
              <span>{path ? `Drop into ${path}/` : "Drop into the server root"}</span>
            </div>
          ) : null}

          {loading ? <Loading label="Reading directory…" minHeight={160} /> : sorted.length === 0 ? (
            <EmptyState
              icon={<FolderOpen size={17} />}
              title={searchResults ? "Nothing matched" : "This folder is empty"}
              description={searchResults ? "Try a different search term." : "Upload files, drag them here, or use New file / New folder."}
            />
          ) : (
            <div>
              <div className="file-row file-head">
                <span />
                <button className="file-sort" onClick={() => toggleSort("name")}>
                  Name {sort.key === "name" ? <ArrowDownUp size={10} /> : null}
                </button>
                <button className="file-sort fmeta" onClick={() => toggleSort("size")}>
                  Size {sort.key === "size" ? <ArrowDownUp size={10} /> : null}
                </button>
                <button className="file-sort fmeta" onClick={() => toggleSort("modified")}>
                  Modified {sort.key === "modified" ? <ArrowDownUp size={10} /> : null}
                </button>
                <span />
              </div>
              {sorted.map((entry) => (
                <div
                  key={entry.path}
                  className={`file-row ${selected.has(entry.path) ? "selected" : ""}`}
                  data-folder={entry.type === "directory" ? entry.path : undefined}
                  draggable={editable}
                  onDragStart={(event) => {
                    event.dataTransfer.setData("text/rslmc-path", entry.path);
                    event.dataTransfer.effectAllowed = "move";
                  }}
                  onDoubleClick={() => void openEntry(entry)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setMenu({ x: event.clientX, y: event.clientY, entry });
                  }}
                >
                  <input
                    type="checkbox"
                    checked={selected.has(entry.path)}
                    onChange={(event) => {
                      const next = new Set(selected);
                      if (event.target.checked) next.add(entry.path); else next.delete(entry.path);
                      setSelected(next);
                    }}
                    aria-label={`Select ${entry.name}`}
                  />
                  <div className="fname" onClick={() => void openEntry(entry)} title={`${entry.name} — double-click to open`}>
                    {entry.type === "directory"
                      ? <Folder size={14} color="var(--blue)" />
                      : entry.editable ? <FileText size={14} color="var(--text-faint)" /> : <File size={14} color="var(--text-faint)" />}
                    <span>{entry.name}{entry.type === "symlink" ? <Pill tone="amber">symlink</Pill> : null}</span>
                  </div>
                  <span className="fmeta">{entry.type === "directory" ? "—" : formatBytes(entry.size)}</span>
                  <span className="fmeta">{formatDateTime(entry.modifiedAt)}</span>
                  <span className="row" style={{ gap: 2, justifyContent: "flex-end" }}>
                    {entry.type === "file" ? (
                      <a
                        className="btn btn-sm btn-ghost btn-icon"
                        href={downloadUrl(entry.path)}
                        download={entry.name}
                        title={`Download ${entry.name}`}
                        aria-label={`Download ${entry.name}`}
                        onClick={(event) => event.stopPropagation()}
                      >
                        <Download size={12} />
                      </a>
                    ) : null}
                    <button
                      className="btn btn-sm btn-ghost btn-icon"
                      title="More actions"
                      aria-label={`More actions for ${entry.name}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
                        setMenu({ x: rect.left, y: rect.bottom + 4, entry });
                      }}
                    >
                      <MoreVertical size={12} />
                    </button>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>

      {menu ? (
        <>
          <div className="file-menu-scrim" onClick={() => setMenu(null)} onContextMenu={(event) => { event.preventDefault(); setMenu(null); }} />
          <div className="file-menu" style={{ left: Math.min(menu.x, window.innerWidth - 200), top: Math.min(menu.y, window.innerHeight - 260) }} role="menu">
            <div className="file-menu-head">{menu.entry.name}</div>
            {menu.entry.type === "directory" ? (
              <button onClick={() => { setMenu(null); void load(menu.entry.path); }}><FolderOpen size={12} /> Open</button>
            ) : menu.entry.editable ? (
              <button onClick={() => { setMenu(null); void openEntry(menu.entry); }}><Pencil size={12} /> Edit</button>
            ) : null}
            {menu.entry.type === "file" ? (
              <a href={downloadUrl(menu.entry.path)} download={menu.entry.name} onClick={() => setMenu(null)}><Download size={12} /> Download</a>
            ) : null}
            {menu.entry.type === "file" && isArchive(menu.entry.name) ? (
              <button onClick={() => { setMenu(null); void extract(menu.entry); }}><PackageOpen size={12} /> Extract here</button>
            ) : null}
            <div className="file-menu-sep" />
            <button onClick={() => { setMenu(null); setRename({ path: menu.entry.path, value: menu.entry.path }); }}><Pencil size={12} /> Rename / move</button>
            <button onClick={() => { setMenu(null); void duplicate(menu.entry); }}><Copy size={12} /> Duplicate</button>
            <button onClick={() => { setMenu(null); void copyDownloadLink(menu.entry.path); }}><Link2 size={12} /> Copy link</button>
            <div className="file-menu-sep" />
            <button className="danger" onClick={() => { setMenu(null); setConfirmDelete([menu.entry.path]); }}><Trash2 size={12} /> Delete</button>
          </div>
        </>
      ) : null}

      <Modal
        open={editor !== null}
        onClose={() => {
          if (editor?.dirty && !window.confirm("You have unsaved changes. Close anyway?")) return;
          setEditor(null);
        }}
        title={<span className="row" style={{ gap: 8 }}><FileCode2 size={15} /> <span className="mono text-sm">{editor?.path}</span></span>}
        size="wide"
        footer={
          <>
            <span className="text-xs faint" style={{ marginRight: "auto" }}>{editor?.dirty ? "Unsaved changes" : "Saved"}</span>
            <Button onClick={() => setEditor(null)}>Close</Button>
            <Button variant="primary" icon={<Save size={13} />} loading={saving} onClick={() => void save()} disabled={!editor?.dirty}>Save</Button>
          </>
        }
      >
        {editor ? (
          <div className="stack" style={{ gap: 8 }}>
            {editor.path === "server.properties" ? (
              <Banner tone="info" title="Use the Properties page">
                server.properties has a typed editor with validation and restart hints. Editing it here is possible but not validated.
              </Banner>
            ) : null}
            <textarea
              className="file-editor"
              value={editor.content}
              spellCheck={false}
              onChange={(event) => setEditor({ ...editor, content: event.target.value, dirty: true })}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "s") {
                  event.preventDefault();
                  void save();
                }
              }}
            />
            <div className="row text-xs faint">
              <span>{editor.content.split("\n").length} lines · {formatBytes(new Blob([editor.content]).size)}</span>
              <span className="spacer" />
              <span><span className="kbd">Ctrl</span> + <span className="kbd">S</span> to save</span>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={newFile !== null}
        onClose={() => setNewFile(null)}
        title="Create file"
        size="narrow"
        footer={<>
          <Button onClick={() => setNewFile(null)}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={() => void createFile()}>Create &amp; edit</Button>
        </>}
      >
        <Field label="File name" hint={path ? `Created inside ${path}/ — the editor opens right after creation.` : "Created in the server root — the editor opens right after creation."}>
          <Input
            value={newFile ?? ""}
            onChange={(event) => setNewFile(event.target.value)}
            placeholder="notes.txt"
            autoFocus
            onKeyDown={(event) => { if (event.key === "Enter") void createFile(); }}
          />
        </Field>
      </Modal>

      <Modal
        open={newFolder !== null}
        onClose={() => setNewFolder(null)}
        title="Create folder"
        size="narrow"
        footer={<>
          <Button onClick={() => setNewFolder(null)}>Cancel</Button>
          <Button
            variant="primary"
            onClick={async () => {
              const target = path ? `${path}/${newFolder}` : (newFolder ?? "");
              try {
                await api.post(`/api/servers/${server.id}/files/mkdir`, { path: target });
                toast.success("Folder created", target);
                setNewFolder(null);
                await load();
              } catch (err) { toast.fromError(err, "Could not create folder"); }
            }}
          >
            Create
          </Button>
        </>}
      >
        <Field label="Folder name">
          <Input value={newFolder ?? ""} onChange={(event) => setNewFolder(event.target.value)} placeholder="new-folder" autoFocus />
        </Field>
      </Modal>

      <Modal
        open={rename !== null}
        onClose={() => setRename(null)}
        title="Rename or move"
        size="narrow"
        footer={<>
          <Button onClick={() => setRename(null)}>Cancel</Button>
          <Button
            variant="primary"
            onClick={async () => {
              if (!rename) return;
              try {
                await api.post(`/api/servers/${server.id}/files/rename`, { from: rename.path, to: rename.value });
                toast.success("Moved", `${rename.path} → ${rename.value}`);
                setRename(null);
                await load();
              } catch (err) { toast.fromError(err, "Could not rename"); }
            }}
          >
            Apply
          </Button>
        </>}
      >
        <Field label="New path" hint="Relative to the server root. Parent folders are created automatically.">
          <Input value={rename?.value ?? ""} onChange={(event) => setRename(rename ? { ...rename, value: event.target.value } : null)} autoFocus />
        </Field>
      </Modal>

      <ConfirmDialog
        open={confirmDelete !== null}
        title="Delete selected items?"
        confirmLabel="Delete"
        message={<>{confirmDelete?.length} item(s) will be removed from the server directory. This cannot be undone — create a backup first if the data matters.</>}
        onClose={() => setConfirmDelete(null)}
        busy={busy}
        onConfirm={() => void remove(confirmDelete ?? [])}
      />
    </>
  );
}
