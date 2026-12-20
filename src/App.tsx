// v3 - fully bilingual
import { useState, useEffect, useCallback } from "react";
import { t } from "./i18n.js";
import * as XLSX from "xlsx";
import QRCode from "qrcode";
import jsPDF from "jspdf";
import { applyPlugin } from "jspdf-autotable";
import "./promiseWithResolversPolyfill.js";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerSrcText from "pdfjs-dist/build/pdf.worker.min.mjs?raw";
import { supabase } from "./supabase";

// The worker is bundled as raw text (statically, not via a runtime dynamic
// import) and turned into a blob: URL. GitHub Pages does not reliably serve
// a separately-hashed .mjs/.js chunk in a way the browser will accept for a
// dynamic import ("Failed to fetch dynamically imported module"), so this
// avoids any runtime fetch of pdf.js code entirely — everything ships in
// the main bundle up front.
const pdfWorkerBlobUrl = URL.createObjectURL(new Blob([pdfWorkerSrcText], { type: "text/javascript" }));
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerBlobUrl;

// Renders page 1 of a PDF file to a PNG Blob so it can be handled downstream
// exactly like an uploaded image (pin placement, <img> rendering, etc.).
// Large-format sheets (architectural drawings, e.g. ARCH D/E sized floor
// plans) are many times bigger than a letter/A4 page — rendering those at a
// fixed scale can produce a canvas past what browsers allow (commonly
// somewhere around 16-32 million pixels, lower still on mobile), which fails
// silently. The scale is capped so the longest side never exceeds a safe
// pixel budget, regardless of the PDF's physical page size.
const PDF_RENDER_MAX_DIMENSION = 3000;
async function pdfFirstPageToPngBlob(file) {
  const buf = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
  const page = await pdf.getPage(1);
  const nativeViewport = page.getViewport({ scale: 1 });
  const scale = Math.min(2, PDF_RENDER_MAX_DIMENSION / Math.max(nativeViewport.width, nativeViewport.height));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}

const C = {
  bg: "#0d0f12", surface: "#141720", card: "#1a1e2a", border: "#252b3b",
  accent: "#f97316", yellow: "#eab308", green: "#22c55e", red: "#ef4444",
  blue: "#3b82f6", purple: "#a855f7", text: "#e2e8f0", muted: "#64748b", subtle: "#94a3b8",
};

// Fallback only — used if the `sites` table hasn't been migrated/seeded yet or fails to load.
const DEFAULT_SITES = [
  "— Select Site —", "Site1", "Site2", "Site3", "Site4", "Site5", "Site6",
  "Site7B", "Site7C", "Site8", "Site9", "Site9A", "Site9B",
  "Site10", "Site10A", "Site10B", "Site11", "Site12", "Site14", "Site14A", "Site14B", "Storage",
];

const LOG_TYPES = ["Preventive Maintenance", "Corrective Repair", "Inspection", "Overhaul", "Part Replacement"];
const LOG_STATUSES = ["Completed", "In Progress", "Pending", "Cancelled"];
const FREQ_COLORS = { D: C.green, W: C.blue, F: C.purple, M: C.accent };
const FREQ_LABELS = { D: "Daily", W: "Weekly", F: "Bi-weekly", M: "Monthly" };
const CAT_ICONS = { Cleaning: "🧹", Inspection: "🔍", Lubrication: "🔧", Safety: "⚠️" };
const SEVERITY_COLORS = { Critical: C.red, High: C.accent, Medium: C.yellow, Low: C.green };

const ADMIN_EMAIL = import.meta.env.VITE_ADMIN_EMAIL;
const TODAY = new Date().toISOString().split("T")[0];
const uid = (p) => `${p}-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2,5).toUpperCase()}`;
// Postgres unique-violation (23505) on assets.serial_number -> friendly message; anything else -> raw DB message.
const assetDbErrorMessage = (err, lang) => {
  if (err?.code !== "23505") return err.message;
  return err?.message?.includes("asset_code") ? t(lang,"duplicateAssetCode") : t(lang,"duplicateSerialNumber");
};
// Category -> suggested subcategories. Free text is still allowed for anything not listed here.
const CATEGORY_SUBCATEGORIES = {
  "MHE": ["Reach Truck","Electric Forklift","Diesel Forklift","Hand Pallet Truck","Transpalette Single","Transpalette Double"],
  "HVAC": ["AC Split Unit","Cold Room","Freezer"],
};
// Natural sort so "Site2" comes before "Site10" (plain string sort puts "Site10" first).
const byNameNatural = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
const priorityColor = (p) => ({ Critical: C.red, High: C.accent, Medium: C.yellow, Low: C.green }[p] || C.muted);
const notifyAssignee = (recipient, message, linkId) => {
  if (!recipient) return;
  return supabase.from("notifications").insert([{ id: uid("NTF"), recipient, type: "work_order", message, link_type: "work_order", link_id: linkId||null, read: false }]);
};
const logAudit = ({ entityType, entityId, entityLabel, action, performedBy, performedByRole, details, site }) => {
  return supabase.from("audit_log").insert([{ id: uid("AUD"), entity_type: entityType, entity_id: entityId||null, entity_label: entityLabel||null, action, performed_by: performedBy||null, performed_by_role: performedByRole||null, details: details||null, site: site||null }]).then(({ error }) => { if (error) console.error("audit log error:", error); });
};
const statusColor = (s) => ({
  Open: C.accent, "In Progress": C.blue, Completed: C.green, Pending: C.yellow, Missed: C.red,
  Operational: C.green, "Under Maintenance": C.accent, Degraded: C.red,
  Active: C.green, Inactive: C.muted, Cancelled: C.muted, Acknowledged: C.blue, Resolved: C.green,
  "Preventive Maintenance": C.blue, "Corrective Repair": C.red,
  Inspection: C.yellow, Overhaul: C.purple, "Part Replacement": C.accent,
}[s] || C.muted);

const fmt = (n) => n ? `$${Number(n).toLocaleString()}` : "—";
const fmtDate = (d) => d ? new Date(d).toLocaleDateString("en-GB") : "—";
const fmtDateTime = (d) => {
  if (!d) return "—";
  try {
    let normalized = d.replace(" ", "T");
    if (!/[Zz]|[+-]\d{2}:?\d{2}$/.test(normalized)) normalized += "Z";
    const date = new Date(normalized);
    if (isNaN(date.getTime())) return "—";
    return date.toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Africa/Cairo" });
  } catch { return "—"; }
};
const minutesBetween = (a, b) => {
  if (!a || !b) return null;
  const dateA = new Date(a.endsWith("Z") ? a : a + "Z");
  const dateB = new Date(b.endsWith("Z") ? b : b + "Z");
  return Math.round((dateB - dateA) / (1000 * 60));
};
const formatDowntime = (minutes) => {
  if (minutes === null || minutes === undefined) return "—";
  if (minutes === 0) return "< 1 min";
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h}h ${m}min` : `${h}h`;
};

// Generic "print this record" PDF — a key/value field table plus an
// optional log/items table underneath. Used for single-record exports
// (a breakdown, a ticket, a checklist execution) so each shares the same
// look as the rest of the app's PDF exports.
function exportDetailPDF({ title, subtitle, fields, tableTitle, tableHead, tableRows, filename }) {
  applyPlugin(jsPDF);
  const doc = new jsPDF();
  doc.setFillColor(249,115,22); doc.rect(0,0,220,28,"F"); doc.setTextColor(255,255,255); doc.setFontSize(15); doc.setFont("helvetica","bold"); doc.text(title,14,13); doc.setFontSize(10); doc.setFont("helvetica","normal"); doc.text(subtitle||"Facility Command", 14, 21);
  doc.setTextColor(0,0,0);
  doc.autoTable({
    startY: 36,
    body: fields.filter(([,v]) => v!==null && v!==undefined && v!==""),
    theme: "plain", styles: { fontSize: 10, cellPadding: 2 },
    columnStyles: { 0: { fontStyle: "bold", cellWidth: 55, textColor: [100,100,100] } },
    margin: { left: 14, right: 14 },
  });
  if (tableRows && tableRows.length) {
    const y = doc.lastAutoTable.finalY + 10;
    doc.setFontSize(12); doc.setFont("helvetica","bold"); doc.text(tableTitle||"Log", 14, y);
    doc.autoTable({ startY: y+4, head: [tableHead], body: tableRows, headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, styles: { fontSize: 9 }, margin: { left: 14, right: 14 } });
  } else if (tableTitle) {
    const y = doc.lastAutoTable.finalY + 10;
    doc.setFontSize(11); doc.setFont("helvetica","italic"); doc.setTextColor(150,150,150); doc.text(`${tableTitle}: none`, 14, y);
  }
  doc.save(filename);
}

// ─── Shared UI ────────────────────────────────────────────────────────────────
const Badge = ({ label, color }) => (
  <span style={{ background: color+"22", color, border: `1px solid ${color}44`, borderRadius: 4, padding: "2px 8px", fontSize: 11, fontWeight: 700, letterSpacing: "0.05em", textTransform: "uppercase", whiteSpace: "nowrap" }}>{label}</span>
);

const Input = ({ label, value, onChange, type="text", placeholder }) => (
  <div>
    <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.06em" }}>{label}</div>
    <input type={type} value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder}
      style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px", color: C.text, fontSize: 14, boxSizing: "border-box" }} />
  </div>
);

const Textarea = ({ label, value, onChange, placeholder }) => (
  <div>
    <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.06em" }}>{label}</div>
    <textarea value={value} onChange={e => onChange(e.target.value)} rows={3} placeholder={placeholder}
      style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px", color: C.text, fontSize: 14, boxSizing: "border-box", resize: "vertical" }} />
  </div>
);

const Sel = ({ label, value, onChange, options }) => (
  <div>
    <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.06em" }}>{label}</div>
    <select value={value} onChange={e => onChange(e.target.value)}
      style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px", color: C.text, fontSize: 14 }}>
      {options.map(o => <option key={o}>{o}</option>)}
    </select>
  </div>
);

const Btn = ({ children, onClick, variant, disabled, color, small }) => {
  const isPrimary = variant !== "secondary" && variant !== "danger";
  const isDanger = variant === "danger";
  return (
    <button onClick={onClick} disabled={disabled} style={{
      background: isDanger ? C.red+"22" : isPrimary ? (color||C.accent) : "transparent",
      color: isDanger ? C.red : isPrimary ? "#fff" : C.muted,
      border: isDanger ? `1px solid ${C.red}44` : isPrimary ? "none" : `1px solid ${C.border}`,
      borderRadius: 6, padding: small ? "4px 10px" : "7px 14px", fontSize: small ? 12 : 13, fontWeight: 700,
      cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.5 : 1,
    }}>{children}</button>
  );
};

const StatCard = ({ icon, label, value, sub, color }) => (
  <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: "16px 20px", flex: "1 1 140px", borderLeft: `3px solid ${color||C.accent}` }}>
    <div style={{ fontSize: 20, marginBottom: 6 }}>{icon}</div>
    <div style={{ fontSize: 26, fontWeight: 800, color: C.text, fontFamily: "monospace" }}>{value}</div>
    <div style={{ fontSize: 13, color: C.subtle, marginTop: 2 }}>{label}</div>
    {sub && <div style={{ fontSize: 11, color: color||C.accent, marginTop: 4 }}>{sub}</div>}
  </div>
);

const Spinner = ({ lang }) => <div style={{ textAlign: "center", padding: 48, color: C.muted, fontSize: 13 }}>{t(lang||"en","loading")}</div>;

const ErrBanner = ({ msg, onDismiss }) => msg ? (
  <div style={{ background: C.red+"22", border: `1px solid ${C.red}44`, borderRadius: 8, padding: "10px 16px", marginBottom: 16, display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13, color: C.red }}>
    {msg} <button onClick={onDismiss} style={{ background: "none", border: "none", color: C.red, cursor: "pointer", fontSize: 16 }}>x</button>
  </div>
) : null;

const OkBanner = ({ msg, onDismiss }) => msg ? (
  <div style={{ background: C.green+"22", border: `1px solid ${C.green}44`, borderRadius: 8, padding: "10px 16px", marginBottom: 16, display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13, color: C.green }}>
    {msg} <button onClick={onDismiss} style={{ background: "none", border: "none", color: C.green, cursor: "pointer", fontSize: 16 }}>x</button>
  </div>
) : null;

const StatusSel = ({ value, options, onChange }) => (
  <select value={value} onChange={e => onChange(e.target.value)} style={{
    background: statusColor(value)+"22", color: statusColor(value), border: `1px solid ${statusColor(value)}44`,
    borderRadius: 4, padding: "3px 6px", fontSize: 11, fontWeight: 700, cursor: "pointer", textTransform: "uppercase", letterSpacing: "0.05em",
  }}>
    {options.map(o => <option key={o} value={o}>{o}</option>)}
  </select>
);

const EditModal = ({ title, fields, data, onSave, onClose, lang }) => {
  const [form, setForm] = useState({ ...data });
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));
  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000aa", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }}>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, padding: 24, width: "100%", maxWidth: 560, maxHeight: "90vh", overflowY: "auto" }}>
        <div style={{ fontSize: 15, fontWeight: 700, color: C.accent, marginBottom: 20, textTransform: "uppercase" }}>{t(lang,"edit")} {title}</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
          {fields.map(({ key, label, type, options }) =>
            options ? <Sel key={key} label={label} value={form[key]||""} onChange={f(key)} options={options} />
              : <Input key={key} label={label} value={form[key]||""} onChange={f(key)} type={type||"text"} />
          )}
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 20 }}>
          <Btn onClick={() => onSave(form)}>{t(lang,"save")}</Btn>
          <Btn variant="secondary" onClick={onClose}>{t(lang,"cancel")}</Btn>
        </div>
      </div>
    </div>
  );
};

const ConfirmDel = ({ name, onConfirm, onClose, lang }) => (
  <div style={{ position: "fixed", inset: 0, background: "#000000aa", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }}>
    <div style={{ background: C.card, border: `1px solid ${C.red}44`, borderRadius: 12, padding: 24, width: "100%", maxWidth: 400 }}>
      <div style={{ fontSize: 15, fontWeight: 700, color: C.red, marginBottom: 12 }}>{t(lang,"confirmDelete")}</div>
      <div style={{ fontSize: 13, color: C.subtle, marginBottom: 20 }}>{t(lang,"delete")} <strong style={{ color: C.text }}>{name}</strong>? {t(lang,"deleteConfirmMsg")}</div>
      <div style={{ display: "flex", gap: 8 }}>
        <Btn variant="danger" onClick={onConfirm}>{t(lang,"delete")}</Btn>
        <Btn variant="secondary" onClick={onClose}>{t(lang,"cancel")}</Btn>
      </div>
    </div>
  </div>
);
// ─── ISSUE REPORT MODAL ───────────────────────────────────────────────────────
function IssueReportModal({ asset, userRole, onClose, onReported, onWorkOrderCreated, lang }) {
  const [form, setForm] = useState({ description: "", severity: "Medium", reported_by: userRole.name || "" });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));

  const submit = async () => {
    if (!form.description) { setError(t(lang,"issueDescription")); return; }
    if (!form.reported_by) { setError(t(lang,"yourName")); return; }
    setSaving(true); setError(null);
    const now = new Date().toISOString();
    const issueId = uid("ISS");
    const woId = uid("WO");

    // Create issue record
    const record = {
      id: issueId, asset_id: asset.id, asset_name: asset.name, site: asset.location,
      reported_by: form.reported_by, reported_at: now,
      description: form.description, severity: form.severity, status: "Open",
      work_order_id: woId,
    };
    const { error: err } = await supabase.from("issue_reports").insert([record]);
    if (err) { setError(err.message); setSaving(false); return; }

    // Auto-create work order
    const newWO = {
      id: woId, title: `Issue — ${asset.name}: ${form.description.slice(0,50)}`,
      asset: asset.name, asset_id: asset.id, category: asset.category||null, priority: form.severity === "Critical" ? "Critical" : form.severity === "High" ? "High" : "Medium",
      status: "Open", assignee: null,
      start_date: now.split("T")[0], due: null, vendor: null, site: asset.location, issue_id: issueId,
    };
    await supabase.from("work_orders").insert([newWO]);
    if (onWorkOrderCreated) onWorkOrderCreated(newWO);

    // Send email notification
    try {
      await fetch("https://evwsdzqgvrwbjusjmrdc.supabase.co/functions/v1/notify-breakdown", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}` },
        body: JSON.stringify({ breakdown: { ...record, type: "issue" }, type: "reported" }),
      });
    } catch (e) { console.error("Email error:", e); }

    onReported(record);
    onClose();
    setSaving(false);
  };

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 2000, padding: 16 }}>
      <div style={{ background: C.card, border: `2px solid ${C.yellow}44`, borderRadius: 12, width: "100%", maxWidth: 500 }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, background: C.yellow+"11" }}>
          <div style={{ fontSize: 17, fontWeight: 700, color: C.yellow }}>⚠️ {t(lang,"reportIssue")}</div>
          <div style={{ fontSize: 13, color: C.muted, marginTop: 4 }}>{asset.name} · {asset.location}</div>
          <div style={{ fontSize: 12, color: C.yellow, marginTop: 6, background: C.yellow+"22", borderRadius: 6, padding: "6px 10px", display: "inline-block" }}>
            {t(lang,"equipmentStillRunning")}
          </div>
        </div>
        <div style={{ padding: 24 }}>
          <ErrBanner msg={error} onDismiss={() => setError(null)} />
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <Input label={t(lang,"yourName")} value={form.reported_by} onChange={f("reported_by")} />
            <Sel label={t(lang,"severity")} value={form.severity} onChange={f("severity")} options={["Critical","High","Medium","Low"]} />
            <Textarea label={t(lang,"issueDescription")} value={form.description} onChange={f("description")} placeholder="Describe the issue — noise, leak, warning light, performance drop..." />
            <div style={{ background: C.green+"11", border: `1px solid ${C.green}44`, borderRadius: 8, padding: 12, fontSize: 12, color: C.green }}>
              ✅ Equipment status will NOT change — it remains Operational
            </div>
            <div style={{ background: C.blue+"11", border: `1px solid ${C.blue}44`, borderRadius: 8, padding: 12, fontSize: 12, color: C.blue }}>
              📋 A work order will be automatically created for maintenance
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 20 }}>
            <Btn onClick={submit} disabled={saving} color={C.yellow}>{saving ? t(lang,"reporting") : `⚠️ ${t(lang,"reportIssue")}`}</Btn>
            <Btn variant="secondary" onClick={onClose}>{t(lang,"cancel")}</Btn>
          </div>
        </div>
      </div>
    </div>
  );
}
// ─── BREAKDOWN REPORT MODAL ───────────────────────────────────────────────────
function BreakdownReportModal({ asset, userRole, onClose, onReported, onWorkOrderCreated, lang }) {
  const [form, setForm] = useState({ description: "", severity: "High", reported_by: userRole.name || "", target_date: "" });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));

  const submit = async () => {
    if (!form.description) { setError(t(lang,"describeIssue")); return; }
    if (!form.reported_by) { setError(t(lang,"yourName")); return; }
    setSaving(true); setError(null);
    const now = new Date().toISOString();
    const woId = uid("WO");
    const record = { id: uid("BRK"), asset_id: asset.id, asset_name: asset.name, site: asset.location, reported_by: form.reported_by, reported_at: now, downtime_start: now, description: form.description, severity: form.severity, status: "Open", work_order_id: woId, target_date: form.target_date||null };
    const { error: err } = await supabase.from("breakdown_reports").insert([record]);
    if (err) { setError(err.message); setSaving(false); return; }
    await supabase.from("assets").update({ status: "Under Maintenance" }).eq("id", asset.id);
    const newWO = { id: woId, title: `Breakdown — ${asset.name}: ${form.description.slice(0,50)}`, asset: asset.name, asset_id: asset.id, category: asset.category||null, priority: form.severity==="Critical"?"Critical":form.severity==="High"?"High":"Medium", status: "Open", assignee: null, start_date: now.split("T")[0], due: form.target_date||null, vendor: null, site: asset.location, breakdown_id: record.id };
    const { error: woErr } = await supabase.from("work_orders").insert([newWO]);
    if (woErr) { setError(`Breakdown saved, but its work order failed to create: ${woErr.message}`); setSaving(false); return; }
    if (onWorkOrderCreated) onWorkOrderCreated(newWO);
    onReported(record);
    onClose();
    setSaving(false);
  };

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 2000, padding: 16 }}>
      <div style={{ background: C.card, border: `2px solid ${C.red}44`, borderRadius: 12, width: "100%", maxWidth: 500 }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, background: C.red+"11" }}>
          <div style={{ fontSize: 17, fontWeight: 700, color: C.red }}>🚨 {t(lang,"reportBreakdown")}</div>
          <div style={{ fontSize: 13, color: C.muted, marginTop: 4 }}>{asset.name} · {asset.location}</div>
        </div>
        <div style={{ padding: 24 }}>
          <ErrBanner msg={error} onDismiss={() => setError(null)} />
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <Input label={t(lang,"yourName")} value={form.reported_by} onChange={f("reported_by")} />
            <Sel label={t(lang,"severity")} value={form.severity} onChange={f("severity")} options={["Critical","High","Medium","Low"]} />
            <Textarea label={t(lang,"describeIssue")} value={form.description} onChange={f("description")} />
            {(userRole?.role==="supervisor"||userRole?.role==="engineer"||userRole?.role==="admin") && (
              <Input label={t(lang,"targetResolutionDate")} value={form.target_date} onChange={f("target_date")} type="date" />
            )}
            <div style={{ background: C.yellow+"11", border: `1px solid ${C.yellow}44`, borderRadius: 8, padding: 12, fontSize: 12, color: C.yellow }}>
              {t(lang,"downtimeStartsNow")}: <strong>{new Date().toLocaleString("en-GB")}</strong>
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 20 }}>
            <Btn onClick={submit} disabled={saving} color={C.red}>{saving ? t(lang,"reporting") : `🚨 ${t(lang,"reportBreakdown")}`}</Btn>
            <Btn variant="secondary" onClick={onClose}>{t(lang,"cancel")}</Btn>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── ADD UPDATE MODAL (append a note to an already-open breakdown/issue) ──────
function AddUpdateModal({ item, table, userRole, lang, onClose, onUpdated }) {
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  const submit = async () => {
    if (!note.trim()) { setError(t(lang,"addUpdateNote")); return; }
    setSaving(true); setError(null);
    const entry = { note: note.trim(), by: userRole?.name || "—", at: new Date().toISOString() };
    const newUpdates = [...(item.updates||[]), entry];
    const { error: err } = await supabase.from(table).update({ updates: newUpdates }).eq("id", item.id);
    if (err) { setError(err.message); setSaving(false); return; }
    onUpdated({ ...item, updates: newUpdates });
    onClose();
  };

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 2000, padding: 16 }}>
      <div style={{ background: C.card, border: `2px solid ${C.blue}44`, borderRadius: 12, width: "100%", maxWidth: 480 }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, background: C.blue+"11" }}>
          <div style={{ fontSize: 17, fontWeight: 700, color: C.blue }}>📝 {t(lang,"addUpdate")}</div>
          <div style={{ fontSize: 13, color: C.muted, marginTop: 4 }}>{item.asset_name} · {item.status}</div>
        </div>
        <div style={{ padding: 24 }}>
          <ErrBanner msg={error} onDismiss={() => setError(null)} />
          <Textarea label={t(lang,"addUpdateNote")} value={note} onChange={setNote} placeholder={t(lang,"addUpdateNotePlaceholder")} />
          <div style={{ display: "flex", gap: 8, marginTop: 20 }}>
            <Btn onClick={submit} disabled={saving} color={C.blue}>{saving ? t(lang,"reporting") : t(lang,"addUpdate")}</Btn>
            <Btn variant="secondary" onClick={onClose}>{t(lang,"cancel")}</Btn>
          </div>
        </div>
      </div>
    </div>
  );
}

const UpdatesLog = ({ updates, lang }) => (!updates || updates.length === 0) ? null : (
  <div style={{ background: C.surface, borderRadius: 8, padding: 12, marginBottom: 14 }}>
    <div style={{ fontSize: 11, color: C.muted, textTransform: "uppercase", marginBottom: 8 }}>📝 {t(lang,"updatesLog")}</div>
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {updates.map((u,i) => (
        <div key={i} style={{ fontSize: 12, color: C.subtle }}>
          <span style={{ color: C.text, fontWeight: 600 }}>{u.by}</span> · <span style={{ color: C.muted }}>{fmtDateTime(u.at)}</span>
          <div style={{ marginTop: 2 }}>{u.note}</div>
        </div>
      ))}
    </div>
  </div>
);

// ─── PASSWORD RE-AUTH (required before any critical status change) ───────────
function PasswordConfirm({ lang, actionLabel, onConfirmed, color = C.green, disabled }) {
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [show, setShow] = useState(false);

  const confirm = async () => {
    if (!password) { setError(t(lang,"enterPasswordToApprove")); return; }
    setSaving(true); setError(null);
    const { data: sessionData } = await supabase.auth.getSession();
    const email = sessionData?.session?.user?.email;
    const { error: authErr } = await supabase.auth.signInWithPassword({ email, password });
    if (authErr) { setError(t(lang,"incorrectPassword")); setSaving(false); return; }
    await onConfirmed();
    setSaving(false);
  };

  return !show ? (
    <Btn onClick={() => setShow(true)} disabled={disabled} color={color}>{actionLabel}</Btn>
  ) : (
    <div>
      <Input label={t(lang,"confirmPassword")} value={password} type="password" onChange={v => { setPassword(v); setError(null); }} />
      {error && <div style={{ color: C.red, fontSize: 12, marginTop: 6 }}>{error}</div>}
      <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
        <Btn onClick={confirm} disabled={saving||!password} color={color}>{saving?"Verifying...":actionLabel}</Btn>
        <Btn variant="secondary" onClick={() => { setShow(false); setPassword(""); }}>{t(lang,"cancel")}</Btn>
      </div>
    </div>
  );
}

// ─── BREAKDOWN RESOLUTION MODAL ───────────────────────────────────────────────
function BreakdownResolveModal({ breakdown, userRole, vendors, onClose, onResolved, lang }) {
  const [form, setForm] = useState({ resolved_by: userRole.name || "", maintenance_notes: "", vendor: "" });
  const [error, setError] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));
  const vendorOptions = ["— None —", ...vendors.filter(v => v.status === "Active").map(v => v.name)];
  const downtimeMins = minutesBetween(breakdown.downtime_start, new Date().toISOString());

  const tryProceed = () => {
    if (!form.resolved_by) { setError(t(lang,"yourName")); return; }
    if (!form.maintenance_notes) { setError(t(lang,"maintenanceNotes")); return; }
    setError(null);
    setConfirming(true);
  };

  const submit = async () => {
    const now = new Date().toISOString();
    const hours = minutesBetween(breakdown.downtime_start, now);
    const isSupervisorOrAdmin = userRole?.role === "supervisor" || userRole?.role === "engineer" || userRole?.role === "admin";
    const newStatus = isSupervisorOrAdmin ? "Pending Operator Confirmation" : "Pending Supervisor Approval";
    await supabase.from("breakdown_reports").update({ status: newStatus, resolved_by: form.resolved_by, resolved_at: now, downtime_end: now, downtime_hours: hours, maintenance_notes: form.maintenance_notes, supervisor_approved_by: isSupervisorOrAdmin ? userRole?.name : null, supervisor_approved_at: isSupervisorOrAdmin ? now : null }).eq("id", breakdown.id);
    // Asset stays Under Maintenance until Operator gives final confirmation
    const isSupervisorOrAdmin2 = isSupervisorOrAdmin;
    const logRecord = { id: uid("LOG"), asset_id: breakdown.asset_id, asset_name: breakdown.asset_name, log_type: "Corrective Repair", title: `Breakdown Repair — ${breakdown.severity} severity`, description: `BREAKDOWN REPORTED BY: ${breakdown.reported_by}\n\nISSUE: ${breakdown.description}\n\nMAINTENANCE NOTES: ${form.maintenance_notes}`, performed_by: form.resolved_by, vendor: form.vendor === "— None —" ? null : form.vendor || null, start_date: breakdown.downtime_start ? breakdown.downtime_start.split("T")[0] : TODAY, end_date: TODAY, cost: null, status: isSupervisorOrAdmin2 ? "Completed" : "In Progress", approval_status: isSupervisorOrAdmin2 ? "Approved" : "Pending", approved_by: isSupervisorOrAdmin2 ? userRole?.name : null, approved_at: isSupervisorOrAdmin2 ? new Date().toISOString() : null, breakdown_id: breakdown.id, downtime_start: breakdown.downtime_start ? breakdown.downtime_start.split("T")[0] : null, downtime_end: TODAY, downtime_hours: hours };
    await supabase.from("maintenance_logs").insert([logRecord]);
    if (breakdown.work_order_id) {
      await supabase.from("work_orders").update({ status: "Completed" }).eq("id", breakdown.work_order_id);
    } else {
      // Legacy breakdown filed before WO linkage existed — fall back to the old best-effort match.
      const { data: openWOs } = await supabase.from("work_orders").select("id").eq("asset", breakdown.asset_name).in("status", ["Open","In Progress","Pending"]);
      if (openWOs?.length) await supabase.from("work_orders").update({ status: "Completed" }).in("id", openWOs.map(w => w.id));
    }
    logAudit({ entityType: "breakdown", entityId: breakdown.id, entityLabel: breakdown.asset_name, action: "updated", performedBy: form.resolved_by||userRole?.name, performedByRole: userRole?.role, details: `Repaired · status: ${newStatus}`, site: breakdown.site });
    onResolved({ ...breakdown, status: "Resolved", downtime_end: now, downtime_hours: hours });
    onClose();
  };

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 2000, padding: 16 }}>
      <div style={{ background: C.card, border: `2px solid ${C.green}44`, borderRadius: 12, width: "100%", maxWidth: 560, maxHeight: "90vh", overflowY: "auto" }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, background: C.green+"11" }}>
          <div style={{ fontSize: 17, fontWeight: 700, color: C.green }}>✅ {t(lang,"markResolved")}</div>
          <div style={{ fontSize: 13, color: C.muted, marginTop: 4 }}>{breakdown.asset_name} · {breakdown.site}</div>
        </div>
        <div style={{ padding: 24 }}>
          <ErrBanner msg={error} onDismiss={() => setError(null)} />
          <div style={{ background: C.red+"11", border: `1px solid ${C.red}33`, borderRadius: 8, padding: 14, marginBottom: 18 }}>
            <div style={{ fontSize: 12, color: C.muted, marginBottom: 8, textTransform: "uppercase", fontWeight: 600 }}>{t(lang,"breakdownDetails")}</div>
            <div style={{ fontSize: 13, color: C.text, marginBottom: 6 }}><strong>{t(lang,"reportedBy")}:</strong> {breakdown.reported_by}</div>
            <div style={{ fontSize: 13, color: C.text, marginBottom: 6 }}><strong>{t(lang,"reportedAt")}:</strong> {fmtDateTime(breakdown.reported_at)}</div>
            <div style={{ fontSize: 13, color: C.text, marginBottom: 6 }}><strong>{t(lang,"issue")}:</strong> {breakdown.description}</div>
            <div style={{ fontSize: 13, color: C.yellow, fontWeight: 700 }}>⏱ {t(lang,"downtime")}: {formatDowntime(downtimeMins)}</div>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <Input label={t(lang,"yourName")} value={form.resolved_by} onChange={f("resolved_by")} />
            <Sel label={t(lang,"vendorContractor")} value={form.vendor} onChange={f("vendor")} options={vendorOptions} />
            <Textarea label={t(lang,"maintenanceNotes")} value={form.maintenance_notes} onChange={f("maintenance_notes")} />
            <div style={{ background: C.green+"11", border: `1px solid ${C.green}44`, borderRadius: 8, padding: 12, fontSize: 12, color: C.green }}>
              ✅ {t(lang,"operationalStatus")} · {new Date().toLocaleString("en-GB")}
            </div>
          </div>
          <div style={{ marginTop: 20 }}>
            {confirming ? (
              <PasswordConfirm lang={lang} actionLabel={`✅ ${t(lang,"markResolved")}`} onConfirmed={submit} />
            ) : (
              <div style={{ display: "flex", gap: 8 }}>
                <Btn onClick={tryProceed} color={C.green}>✅ {t(lang,"markResolved")}</Btn>
                <Btn variant="secondary" onClick={onClose}>{t(lang,"cancel")}</Btn>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function BreakdownApprovalStep({ breakdown, userRole, lang, onApproved }) {
  const approve = async () => {
    const now = new Date().toISOString();
    await supabase.from("breakdown_reports").update({ status: "Pending Operator Confirmation", supervisor_approved_by: userRole?.name, supervisor_approved_at: now }).eq("id", breakdown.id);
    logAudit({ entityType: "breakdown", entityId: breakdown.id, entityLabel: breakdown.asset_name, action: "approved", performedBy: userRole?.name, performedByRole: userRole?.role, site: breakdown.site });
    onApproved({ ...breakdown, status: "Pending Operator Confirmation", supervisor_approved_by: userRole?.name, supervisor_approved_at: now });
  };
  return (
    <div style={{ background: C.yellow+"11", border: `1px solid ${C.yellow}44`, borderRadius: 8, padding: 14, marginBottom: 14 }}>
      <div style={{ fontSize: 12, color: C.yellow, fontWeight: 700, marginBottom: 10 }}>⏳ {t(lang,"pendingSupervisorApproval")}</div>
      <PasswordConfirm lang={lang} actionLabel="✓ Confirm & Approve" onConfirmed={approve} />
    </div>
  );
}

function BreakdownOperatorConfirm({ breakdown, userRole, lang, onConfirmed }) {
  const isReporter = userRole?.name === breakdown.reported_by;

  const confirm = async () => {
    const now = new Date().toISOString();
    await supabase.from("breakdown_reports").update({ status: "Resolved", operator_confirmed_by: userRole?.name, operator_confirmed_at: now }).eq("id", breakdown.id);
    await supabase.from("assets").update({ status: "Operational" }).eq("id", breakdown.asset_id);
    await supabase.from("maintenance_logs").update({ approval_status: "Approved", approved_by: breakdown.supervisor_approved_by || userRole?.name, approved_at: breakdown.supervisor_approved_at || now, status: "Completed" }).eq("breakdown_id", breakdown.id);
    logAudit({ entityType: "breakdown", entityId: breakdown.id, entityLabel: breakdown.asset_name, action: "closed", performedBy: userRole?.name, performedByRole: userRole?.role, details: "Operator confirmed resolution", site: breakdown.site });
    onConfirmed({ ...breakdown, status: "Resolved", operator_confirmed_by: userRole?.name, operator_confirmed_at: now });
  };

  return (
    <div style={{ background: C.blue+"11", border: `1px solid ${C.blue}44`, borderRadius: 8, padding: 14, marginBottom: 14 }}>
      <div style={{ fontSize: 12, color: C.blue, fontWeight: 700, marginBottom: 10 }}>👁 {t(lang,"pendingOperatorConfirmation")}</div>
      {isReporter ? (
        <PasswordConfirm lang={lang} actionLabel={t(lang,"operatorConfirm")} onConfirmed={confirm} />
      ) : (
        <div style={{ fontSize: 12, color: C.muted }}>{t(lang,"awaitingYourConfirmation")} ({breakdown.reported_by})</div>
      )}
    </div>
  );
}

function IssueApprovalStep({ issue, userRole, lang, onApproved }) {
  const approve = async () => {
    const now = new Date().toISOString();
    await supabase.from("issue_reports").update({ status: "Pending Operator Confirmation", supervisor_approved_by: userRole?.name, supervisor_approved_at: now }).eq("id", issue.id);
    if (issue.work_order_id) await supabase.from("work_orders").update({ status: "Completed" }).eq("id", issue.work_order_id);
    logAudit({ entityType: "issue", entityId: issue.id, entityLabel: issue.asset_name, action: "approved", performedBy: userRole?.name, performedByRole: userRole?.role, site: issue.site });
    onApproved({ ...issue, status: "Pending Operator Confirmation", supervisor_approved_by: userRole?.name, supervisor_approved_at: now });
  };
  return (
    <div style={{ background: C.yellow+"11", border: `1px solid ${C.yellow}44`, borderRadius: 8, padding: 14, marginBottom: 12 }}>
      <div style={{ fontSize: 12, color: C.yellow, fontWeight: 700, marginBottom: 10 }}>⏳ {t(lang,"pendingSupervisorApproval")}</div>
      <PasswordConfirm lang={lang} actionLabel="✓ Confirm & Approve" onConfirmed={approve} />
    </div>
  );
}

function IssueOperatorConfirm({ issue, userRole, lang, onConfirmed }) {
  const isReporter = userRole?.name === issue.reported_by;

  const confirm = async () => {
    const now = new Date().toISOString();
    await supabase.from("issue_reports").update({ status: "Resolved", operator_confirmed_by: userRole?.name, operator_confirmed_at: now }).eq("id", issue.id);
    logAudit({ entityType: "issue", entityId: issue.id, entityLabel: issue.asset_name, action: "closed", performedBy: userRole?.name, performedByRole: userRole?.role, details: "Operator confirmed resolution", site: issue.site });
    onConfirmed({ ...issue, status: "Resolved", operator_confirmed_by: userRole?.name, operator_confirmed_at: now });
  };

  return (
    <div style={{ background: C.blue+"11", border: `1px solid ${C.blue}44`, borderRadius: 8, padding: 14, marginBottom: 12 }}>
      <div style={{ fontSize: 12, color: C.blue, fontWeight: 700, marginBottom: 10 }}>👁 {t(lang,"pendingOperatorConfirmation")}</div>
      {isReporter ? (
        <PasswordConfirm lang={lang} actionLabel={t(lang,"operatorConfirm")} onConfirmed={confirm} />
      ) : (
        <div style={{ fontSize: 12, color: C.muted }}>{t(lang,"awaitingYourConfirmation")} ({issue.reported_by})</div>
      )}
    </div>
  );
}

// ─── BREAKDOWNS TAB ───────────────────────────────────────────────────────────
function Breakdowns({ userRole, assets, setAssets, vendors, workOrders, setWorkOrders, technicians, lang, setIssuesFromParent, isMaintenance, isSupervisor, isEngineer }) {
  const [breakdowns, setBreakdowns] = useState([]);
  const [issues, setIssues] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);
  const [showReportForm, setShowReportForm] = useState(false);
  const [showIssueForm, setShowIssueForm] = useState(false);
  const [resolveItem, setResolveItem] = useState(null);
  const [filter, setFilter] = useState("Open");
  const [activeView, setActiveView] = useState("breakdowns");
  const [selectedAsset, setSelectedAsset] = useState(null);
  const [selectedIssueAsset, setSelectedIssueAsset] = useState(null);
  const [updateTarget, setUpdateTarget] = useState(null); // { item, table }
  const [editingTargetDate, setEditingTargetDate] = useState(null); // breakdown id
  const [targetDateInput, setTargetDateInput] = useState("");
  const [assigningItem, setAssigningItem] = useState(null); // { item, table }
  const [assigneeInput, setAssigneeInput] = useState("");
  const canSetTargetDate = isSupervisor || isEngineer;
  const technicianOptions = ["— Unassigned —", ...(technicians||[]).map(tc => tc.name)];

  useEffect(() => { loadAll(); }, []);

  const saveBreakdownTargetDate = async (b) => {
    const { error: err } = await supabase.from("breakdown_reports").update({ target_date: targetDateInput||null }).eq("id", b.id);
    if (err) { setError(err.message); return; }
    setBreakdowns(prev => prev.map(x => x.id===b.id ? { ...x, target_date: targetDateInput||null } : x));
    if (b.work_order_id) {
      await supabase.from("work_orders").update({ due: targetDateInput||null }).eq("id", b.work_order_id);
      setWorkOrders(prev => prev.map(w => w.id===b.work_order_id ? { ...w, due: targetDateInput||null } : w));
    }
    setEditingTargetDate(null);
  };

  const saveAssignment = async () => {
    const { item, table } = assigningItem;
    const assignee = assigneeInput === "— Unassigned —" ? null : assigneeInput || null;
    const { error: err } = await supabase.from(table).update({ assignee }).eq("id", item.id);
    if (err) { setError(err.message); return; }
    const setter = table === "breakdown_reports" ? setBreakdowns : setIssues;
    setter(prev => prev.map(x => x.id===item.id ? { ...x, assignee } : x));
    if (table === "issue_reports" && setIssuesFromParent) setIssuesFromParent(prev => prev.map(x => x.id===item.id ? { ...x, assignee } : x));
    if (item.work_order_id) {
      await supabase.from("work_orders").update({ assignee }).eq("id", item.work_order_id);
      setWorkOrders(prev => prev.map(w => w.id===item.work_order_id ? { ...w, assignee } : w));
    }
    if (assignee && assignee !== item.assignee) await notifyAssignee(assignee, `${t(lang,"assignedToWO")}: ${item.asset_name} — ${item.description?.slice(0,50)||""}`, item.work_order_id||item.id);
    setAssigningItem(null);
  };

  const exportBreakdownPDF = (b) => {
    exportDetailPDF({
      title: "BREAKDOWN REPORT",
      subtitle: `${b.asset_name} — ${b.site||"—"}`,
      fields: [
        [t(lang,"assetName"), b.asset_name], [t(lang,"site"), b.site],
        [t(lang,"severity"), b.severity], [t(lang,"status"), b.status],
        [t(lang,"reportedBy"), b.reported_by], [t(lang,"date"), fmtDateTime(b.reported_at)],
        [t(lang,"issue"), b.description],
        [t(lang,"downtimeStarted"), fmtDateTime(b.downtime_start)], [t(lang,"backToOperation"), fmtDateTime(b.downtime_end)],
        [t(lang,"totalDowntime"), formatDowntime(b.downtime_hours ? Math.round(b.downtime_hours*60) : (b.downtime_hours===0?0:null))],
        [t(lang,"targetResolutionDate"), b.target_date?fmtDate(b.target_date):null],
        [t(lang,"acknowledged"), b.acknowledged_by ? `${b.acknowledged_by} · ${fmtDateTime(b.acknowledged_at)}` : null],
        [t(lang,"resolvedBy"), b.resolved_by ? `${b.resolved_by} · ${fmtDateTime(b.resolved_at)}` : null],
        [t(lang,"maintenanceNotes"), b.maintenance_notes],
        [t(lang,"approvedBy"), b.supervisor_approved_by ? `${b.supervisor_approved_by} · ${fmtDateTime(b.supervisor_approved_at)}` : null],
        [t(lang,"confirmedBy"), b.operator_confirmed_by ? `${b.operator_confirmed_by} · ${fmtDateTime(b.operator_confirmed_at)}` : null],
        [t(lang,"linkedWorkOrder"), b.work_order_id],
      ],
      tableTitle: t(lang,"updatesLog"),
      tableHead: [t(lang,"date"), t(lang,"performedBy"), t(lang,"descriptionNotes")],
      tableRows: (b.updates||[]).map(u => [fmtDateTime(u.at), u.by, u.note]),
      filename: `Breakdown_${b.id}_${TODAY}.pdf`,
    });
  };

  const exportIssuePDF = (issue) => {
    exportDetailPDF({
      title: "ISSUE REPORT",
      subtitle: `${issue.asset_name} — ${issue.site||"—"}`,
      fields: [
        [t(lang,"assetName"), issue.asset_name], [t(lang,"site"), issue.site],
        [t(lang,"severity"), issue.severity], [t(lang,"status"), issue.status],
        [t(lang,"reportedBy"), issue.reported_by], [t(lang,"date"), fmtDateTime(issue.reported_at)],
        [t(lang,"issue"), issue.description],
        [t(lang,"acknowledged"), issue.acknowledged_by ? `${issue.acknowledged_by} · ${fmtDateTime(issue.acknowledged_at)}` : null],
        [t(lang,"resolvedBy"), issue.resolved_by ? `${issue.resolved_by} · ${fmtDateTime(issue.resolved_at)}` : null],
        [t(lang,"approvedBy"), issue.supervisor_approved_by ? `${issue.supervisor_approved_by} · ${fmtDateTime(issue.supervisor_approved_at)}` : null],
        [t(lang,"confirmedBy"), issue.operator_confirmed_by ? `${issue.operator_confirmed_by} · ${fmtDateTime(issue.operator_confirmed_at)}` : null],
        [t(lang,"linkedWorkOrder"), issue.work_order_id],
      ],
      tableTitle: t(lang,"updatesLog"),
      tableHead: [t(lang,"date"), t(lang,"performedBy"), t(lang,"descriptionNotes")],
      tableRows: (issue.updates||[]).map(u => [fmtDateTime(u.at), u.by, u.note]),
      filename: `Issue_${issue.id}_${TODAY}.pdf`,
    });
  };

  // An asset can have at most one open (non-Resolved) breakdown or issue at a time.
  const openReportFor = (assetId) => {
    const b = breakdowns.find(x => x.asset_id === assetId && x.status !== "Resolved");
    if (b) return { item: b, table: "breakdown_reports" };
    const i = issues.find(x => x.asset_id === assetId && x.status !== "Resolved");
    if (i) return { item: i, table: "issue_reports" };
    return null;
  };

  const loadAll = async () => {
    setLoading(true);
    const [bRes, iRes] = await Promise.all([
      supabase.from("breakdown_reports").select("*").order("reported_at", { ascending: false }),
      supabase.from("issue_reports").select("*").order("reported_at", { ascending: false }),
    ]);
    setBreakdowns(bRes.data || []);
    setIssues(iRes.data || []);
    setLoading(false);
  };

  // A plain maintenance user only sees breakdowns/issues assigned to them; everyone else sees all.
  const myScopeOnly = userRole?.role === "maintenance";
  const visibleBreakdowns = myScopeOnly ? breakdowns.filter(b => b.assignee === userRole.name) : breakdowns;
  const visibleIssues = myScopeOnly ? issues.filter(i => i.assignee === userRole.name) : issues;
  const filtered = filter === "All" ? visibleBreakdowns : visibleBreakdowns.filter(b => b.status === filter);
  const filteredIssues = filter === "All" ? visibleIssues : visibleIssues.filter(i => i.status === filter);
  const openCount = visibleBreakdowns.filter(b => b.status === "Open").length;
  const acknowledgedCount = visibleBreakdowns.filter(b => b.status === "Acknowledged").length;
  const resolvedCount = visibleBreakdowns.filter(b => b.status === "Resolved").length;
  const totalDowntimeMins = visibleBreakdowns.filter(b => b.downtime_hours).reduce((s, b) => s + (b.downtime_hours || 0), 0);
  const openIssues = visibleIssues.filter(i => i.status === "Open").length;
  const resolvedIssues = visibleIssues.filter(i => i.status === "Resolved").length;

  const onReported = async (record) => {
    setBreakdowns(prev => [record, ...prev]);
    setAssets(prev => prev.map(a => a.id === record.asset_id ? { ...a, status: "Under Maintenance" } : a));
    try {
      await fetch("https://evwsdzqgvrwbjusjmrdc.supabase.co/functions/v1/notify-breakdown", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}` },
        body: JSON.stringify({ breakdown: record, type: "reported" }),
      });
    } catch (e) { console.error("Email error:", e); }
    setSuccess(t(lang,"breakdownReported"));
  };

  const onResolved = async (updated) => {
    setBreakdowns(prev => prev.map(b => b.id === updated.id ? updated : b));
    setAssets(prev => prev.map(a => a.id === updated.asset_id ? { ...a, status: "Operational" } : a));
    try {
      await fetch("https://evwsdzqgvrwbjusjmrdc.supabase.co/functions/v1/notify-breakdown", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}` },
        body: JSON.stringify({ breakdown: updated, type: "resolved" }),
      });
    } catch (e) { console.error("Email error:", e); }
    setSuccess(t(lang,"breakdownResolved"));
  };
const onIssueReported = (record) => {
    setIssues(prev => { const updated = [record, ...prev]; if (setIssuesFromParent) setIssuesFromParent(updated); return updated; });
    setSuccess(t(lang,"issueReported"));
  };

  const resolveIssue = async (issue) => {
    const now = new Date().toISOString();
    const newStatus = userRole?.role === "maintenance" ? "Pending Supervisor Approval" : "Resolved";
    await supabase.from("issue_reports").update({ status: newStatus, resolved_by: userRole.name || "", resolved_at: now, supervisor_approved_by: newStatus === "Resolved" ? userRole?.name : null, supervisor_approved_at: newStatus === "Resolved" ? now : null }).eq("id", issue.id);
    if (issue.work_order_id && newStatus === "Resolved") await supabase.from("work_orders").update({ status: "Completed" }).eq("id", issue.work_order_id);

    await supabase.from("maintenance_logs").insert([{
      id: uid("LOG"),
      asset_id: issue.asset_id,
      asset_name: issue.asset_name,
      log_type: "Corrective Repair",
      title: `Issue Resolved — ${issue.severity} severity`,
      description: `ISSUE REPORTED BY: ${issue.reported_by}\n\nDESCRIPTION: ${issue.description}\n\nRESOLVED BY: ${userRole.name || ""}`,
      performed_by: userRole.name || "",
      vendor: null,
      start_date: issue.reported_at ? issue.reported_at.split("T")[0] : TODAY,
      end_date: TODAY,
      cost: null,
      status: "Completed",
      downtime_start: null,
      downtime_end: null,
      downtime_hours: null,
    }]);

    setIssues(prev => { const updated = prev.map(i => i.id === issue.id ? { ...i, status: newStatus, resolved_by: userRole.name, resolved_at: now } : i); if (setIssuesFromParent) setIssuesFromParent(updated); return updated; });
    setSuccess(newStatus === "Resolved" ? t(lang,"resolved") : t(lang,"pendingSupervisorApproval"));
  };

  const acknowledgeIssue = async (issue) => {
    const now = new Date().toISOString();
    await supabase.from("issue_reports").update({ status: "Acknowledged", acknowledged_by: userRole.name || "", acknowledged_at: now }).eq("id", issue.id);
    setIssues(prev => prev.map(i => i.id === issue.id ? { ...i, status: "Acknowledged", acknowledged_by: userRole.name, acknowledged_at: now } : i));
  };
  const acknowledge = async (b) => {
    const now = new Date().toISOString();
    const { error: err } = await supabase.from("breakdown_reports").update({ status: "Acknowledged", acknowledged_by: userRole.name || "", acknowledged_at: now }).eq("id", b.id);
    if (err) { setError(err.message); return; }
    setBreakdowns(prev => prev.map(x => x.id === b.id ? { ...x, status: "Acknowledged", acknowledged_by: userRole.name, acknowledged_at: now } : x));
  };

  return (
    <div>
      {showReportForm && selectedAsset && (
        <BreakdownReportModal asset={selectedAsset} userRole={userRole} lang={lang} onClose={() => { setShowReportForm(false); setSelectedAsset(null); }} onReported={onReported} onWorkOrderCreated={wo => setWorkOrders(prev => [wo, ...prev])} />
      )}
      {showIssueForm && selectedIssueAsset && (
        <IssueReportModal asset={selectedIssueAsset} userRole={userRole} lang={lang} onClose={() => { setShowIssueForm(false); setSelectedIssueAsset(null); }} onReported={onIssueReported} onWorkOrderCreated={wo => setWorkOrders(prev => [wo, ...prev])} />
      )}
      {resolveItem && (
        <BreakdownResolveModal breakdown={resolveItem} userRole={userRole} vendors={vendors} lang={lang} onClose={() => setResolveItem(null)} onResolved={onResolved} />
      )}
      {updateTarget && (
        <AddUpdateModal item={updateTarget.item} table={updateTarget.table} userRole={userRole} lang={lang} onClose={() => setUpdateTarget(null)}
          onUpdated={(updated) => {
            if (updateTarget.table === "breakdown_reports") setBreakdowns(prev => prev.map(x => x.id===updated.id?updated:x));
            else setIssues(prev => { const next = prev.map(x => x.id===updated.id?updated:x); if (setIssuesFromParent) setIssuesFromParent(next); return next; });
          }} />
      )}
      {assigningItem && (
        <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 2000, padding: 16 }}>
          <div style={{ background: C.card, border: `2px solid ${C.blue}44`, borderRadius: 12, width: "100%", maxWidth: 420 }}>
            <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, background: C.blue+"11" }}>
              <div style={{ fontSize: 17, fontWeight: 700, color: C.blue }}>👷 {t(lang,"assignTicket")}</div>
              <div style={{ fontSize: 13, color: C.muted, marginTop: 4 }}>{assigningItem.item.asset_name}</div>
            </div>
            <div style={{ padding: 24 }}>
              <Sel label={t(lang,"assignee")} value={assigneeInput} onChange={setAssigneeInput} options={technicianOptions} />
              <div style={{ display: "flex", gap: 8, marginTop: 20 }}>
                <Btn onClick={saveAssignment} color={C.blue}>{t(lang,"save")}</Btn>
                <Btn variant="secondary" onClick={() => setAssigningItem(null)}>{t(lang,"cancel")}</Btn>
              </div>
            </div>
          </div>
        </div>
      )}
      <ErrBanner msg={error} onDismiss={() => setError(null)} />
      <OkBanner msg={success} onDismiss={() => setSuccess(null)} />

      {/* Stats */}
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 24 }}>
        <StatCard icon="🚨" label={t(lang,"openBreakdowns")} value={openCount} sub={t(lang,"needsAttention")} color={C.red} />
        <StatCard icon="⚠️" label={t(lang,"openIssues")} value={openIssues} sub={t(lang,"equipmentStillRunning")} color={C.yellow} />
        <StatCard icon="👁" label={t(lang,"acknowledged")} value={acknowledgedCount} sub={t(lang,"beingHandled")} color={C.blue} />
        <StatCard icon="✅" label={t(lang,"resolved")} value={resolvedCount + resolvedIssues} sub={t(lang,"thisPeriod")} color={C.green} />
        <StatCard icon="⏱" label={t(lang,"totalDowntime")} value={formatDowntime(totalDowntimeMins)} sub={t(lang,"allBreakdowns")} color={C.purple} />
        <StatCard icon="🏭" label={t(lang,"assetsDown")} value={assets.filter(a => a.status === "Under Maintenance").length} sub={t(lang,"currentlyOffline")} color={C.accent} />
      </div>

      {/* Report Buttons */}
      {userRole?.can_report_breakdowns === false ? (
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 16, marginBottom: 20, fontSize: 13, color: C.muted }}>
          🚫 {t(lang,"noBreakdownReportPermission")}
        </div>
      ) : (
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginBottom: 20 }}>
        <div style={{ background: C.card, border: `1px solid ${C.red}33`, borderRadius: 10, padding: 16 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: C.red, marginBottom: 8 }}>🚨 {t(lang,"reportEquipmentBreakdown")}</div>
          <div style={{ fontSize: 12, color: C.muted, marginBottom: 10 }}>Equipment is DOWN — downtime starts now</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <select onChange={e => setSelectedAsset(assets.find(a => a.id === e.target.value) || null)}
              style={{ flex: 1, minWidth: 150, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "8px", color: C.text, fontSize: 13 }}>
              <option value="">{t(lang,"selectEquipment")}</option>
              {assets.map(a => <option key={a.id} value={a.id}>{a.name} ({a.location}){openReportFor(a.id) ? ` — ${t(lang,"alreadyReportedTag")}` : ""}</option>)}
            </select>
            <Btn onClick={() => {
              if (!selectedAsset) { setError(t(lang,"selectEquipment")); return; }
              const existing = openReportFor(selectedAsset.id);
              if (existing) { setUpdateTarget(existing); return; }
              setShowReportForm(true);
            }} color={C.red}>🚨 {t(lang,"reportBreakdown")}</Btn>
          </div>
          {selectedAsset && openReportFor(selectedAsset.id) && (
            <div style={{ marginTop: 10, fontSize: 12, color: C.yellow }}>⚠️ {t(lang,"assetHasOpenReport")}</div>
          )}
        </div>
        <div style={{ background: C.card, border: `1px solid ${C.yellow}33`, borderRadius: 10, padding: 16 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: C.yellow, marginBottom: 8 }}>⚠️ {t(lang,"reportEquipmentIssue")}</div>
          <div style={{ fontSize: 12, color: C.muted, marginBottom: 10 }}>Equipment is still RUNNING — issue needs attention</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <select onChange={e => setSelectedIssueAsset(assets.find(a => a.id === e.target.value) || null)}
              style={{ flex: 1, minWidth: 150, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "8px", color: C.text, fontSize: 13 }}>
              <option value="">{t(lang,"selectEquipment")}</option>
              {assets.map(a => <option key={a.id} value={a.id}>{a.name} ({a.location}){openReportFor(a.id) ? ` — ${t(lang,"alreadyReportedTag")}` : ""}</option>)}
            </select>
            <Btn onClick={() => {
              if (!selectedIssueAsset) { setError(t(lang,"selectEquipment")); return; }
              const existing = openReportFor(selectedIssueAsset.id);
              if (existing) { setUpdateTarget(existing); return; }
              setShowIssueForm(true);
            }} color={C.yellow}>⚠️ {t(lang,"reportIssue")}</Btn>
          </div>
          {selectedIssueAsset && openReportFor(selectedIssueAsset.id) && (
            <div style={{ marginTop: 10, fontSize: 12, color: C.yellow }}>⚠️ {t(lang,"assetHasOpenReport")}</div>
          )}
        </div>
      </div>
      )}

      {/* View Toggle */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 18, flexWrap: "wrap", gap: 10 }}>
        <div style={{ display: "flex", gap: 6 }}>
          <button onClick={() => setActiveView("breakdowns")} style={{ background: activeView==="breakdowns"?C.red:C.card, color: activeView==="breakdowns"?"#fff":C.muted, border: `1px solid ${activeView==="breakdowns"?C.red:C.border}`, borderRadius: 6, padding: "6px 14px", fontSize: 12, cursor: "pointer", fontWeight: 700 }}>🚨 {t(lang,"breakdowns")} ({visibleBreakdowns.filter(b=>b.status==="Open").length})</button>
          <button onClick={() => setActiveView("issues")} style={{ background: activeView==="issues"?C.yellow:C.card, color: activeView==="issues"?"#fff":C.muted, border: `1px solid ${activeView==="issues"?C.yellow:C.border}`, borderRadius: 6, padding: "6px 14px", fontSize: 12, cursor: "pointer", fontWeight: 700 }}>⚠️ {t(lang,"issues")} ({visibleIssues.filter(i=>i.status==="Open").length})</button>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {["All","Open","Acknowledged","Pending Supervisor Approval","Pending Operator Confirmation","Resolved"].map(s => (
            <button key={s} onClick={() => setFilter(s)} style={{ background: filter===s?C.accent:C.card, color: filter===s?"#fff":C.muted, border: `1px solid ${filter===s?C.accent:C.border}`, borderRadius: 6, padding: "6px 10px", fontSize: 12, cursor: "pointer", fontWeight: 600 }}>
              {s === "All" ? t(lang,"all") : s === "Open" ? t(lang,"open") : s === "Acknowledged" ? t(lang,"acknowledged") : s === "Resolved" ? t(lang,"resolved") : s === "Pending Supervisor Approval" ? t(lang,"pendingSupervisorApproval") : t(lang,"pendingOperatorConfirmation")}
            </button>
          ))}
          <button onClick={loadAll} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "6px 10px", color: C.muted, cursor: "pointer", fontSize: 12 }}>↻</button>
        </div>
      </div>

      {activeView === "breakdowns" && (loading ? <Spinner lang={lang} /> : filtered.length === 0 ? (
        <div style={{ textAlign: "center", padding: 40, color: C.muted, fontSize: 13 }}>{t(lang,"noBreakdownsFound")}</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {filtered.map(b => {
            const isResolved = b.status === "Resolved";
            const isAcknowledged = b.status === "Acknowledged";
            const currentDowntimeMins = isResolved ? Math.round(b.downtime_hours || 0) : minutesBetween(b.downtime_start, new Date().toISOString()) || 0;
            return (
              <div key={b.id} style={{ background: C.card, border: `1px solid ${isResolved?C.green+"44":isAcknowledged?C.blue+"44":C.red+"44"}`, borderRadius: 10, padding: 20 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 10, marginBottom: 14 }}>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                      <span style={{ fontSize: 18 }}>{isResolved?"✅":isAcknowledged?"👁":"🚨"}</span>
                      <div style={{ fontSize: 15, fontWeight: 700, color: C.text }}>{b.asset_name}</div>
                    </div>
                    <div style={{ fontSize: 12, color: C.muted }}>{b.site} · {t(lang,"reportedBy")} {b.reported_by} · {fmtDateTime(b.reported_at)}</div>
                    <div style={{ fontSize: 12, marginTop: 4, display: "flex", alignItems: "center", gap: 6 }}>
                      <span style={{ color: b.assignee?C.blue:C.muted }}>👷 {t(lang,"assignee")}: {b.assignee||t(lang,"unassigned")}</span>
                      {isSupervisor && <button onClick={() => { setAssigningItem({ item: b, table: "breakdown_reports" }); setAssigneeInput(b.assignee||"— Unassigned —"); }} style={{ background: "none", border: "none", color: C.accent, cursor: "pointer", fontSize: 11 }}>✏️</button>}
                    </div>
                    {isAcknowledged && b.acknowledged_by && (
                      <div style={{ fontSize: 12, color: C.blue, marginTop: 4 }}>👁 {t(lang,"acknowledged")}: {b.acknowledged_by} · {fmtDateTime(b.acknowledged_at)}</div>
                    )}
                    {!isResolved && (
                      editingTargetDate===b.id ? (
                        <div style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 6 }}>
                          <input type="date" value={targetDateInput} onChange={e => setTargetDateInput(e.target.value)} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "4px 8px", color: C.text, fontSize: 12 }} />
                          <Btn small onClick={() => saveBreakdownTargetDate(b)}>{t(lang,"save")}</Btn>
                          <Btn small variant="secondary" onClick={() => setEditingTargetDate(null)}>{t(lang,"cancel")}</Btn>
                        </div>
                      ) : (b.target_date ? (
                        <div style={{ fontSize: 12, color: b.target_date < TODAY ? C.red : C.muted, marginTop: 4, display: "flex", alignItems: "center", gap: 6 }}>
                          🎯 {t(lang,"targetResolutionDate")}: {fmtDate(b.target_date)}
                          {canSetTargetDate && <button onClick={() => { setEditingTargetDate(b.id); setTargetDateInput(b.target_date||""); }} style={{ background: "none", border: "none", color: C.accent, cursor: "pointer", fontSize: 11 }}>✏️</button>}
                        </div>
                      ) : canSetTargetDate && (
                        <button onClick={() => { setEditingTargetDate(b.id); setTargetDateInput(""); }} style={{ background: "none", border: `1px dashed ${C.border}`, borderRadius: 4, padding: "3px 8px", color: C.muted, cursor: "pointer", fontSize: 11, marginTop: 6 }}>+ {t(lang,"targetResolutionDate")}</button>
                      ))
                    )}
                  </div>
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <Badge label={b.severity} color={SEVERITY_COLORS[b.severity]||C.muted} />
                    <Badge label={b.status} color={statusColor(b.status)} />
                    <button onClick={() => exportBreakdownPDF(b)} title={t(lang,"exportPDF")} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 13, padding: "4px 8px" }}>📄</button>
                  </div>
                </div>
                <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginBottom: 14 }}>
                  <div style={{ background: C.red+"11", border: `1px solid ${C.red}33`, borderRadius: 8, padding: "10px 16px", flex: "1 1 160px" }}>
                    <div style={{ fontSize: 10, color: C.muted, textTransform: "uppercase", marginBottom: 4 }}>⛔ {t(lang,"downtimeStarted")}</div>
                    <div style={{ fontSize: 13, color: C.red, fontWeight: 700 }}>{fmtDateTime(b.downtime_start)}</div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", color: C.muted, fontSize: 20 }}>→</div>
                  <div style={{ background: isResolved?C.green+"11":C.yellow+"11", border: `1px solid ${isResolved?C.green+"33":C.yellow+"33"}`, borderRadius: 8, padding: "10px 16px", flex: "1 1 160px" }}>
                    <div style={{ fontSize: 10, color: C.muted, textTransform: "uppercase", marginBottom: 4 }}>{isResolved?`✅ ${t(lang,"backToOperation")}`:t(lang,"stillDown")}</div>
                    <div style={{ fontSize: 13, color: isResolved?C.green:C.yellow, fontWeight: 700 }}>{isResolved?fmtDateTime(b.downtime_end):"..."}</div>
                  </div>
                  <div style={{ background: C.purple+"11", border: `1px solid ${C.purple}33`, borderRadius: 8, padding: "10px 16px" }}>
                    <div style={{ fontSize: 10, color: C.muted, textTransform: "uppercase", marginBottom: 4 }}>⏱ {t(lang,"downtime")}</div>
                    <div style={{ fontSize: 13, color: C.purple, fontWeight: 700 }}>{formatDowntime(currentDowntimeMins)}</div>
                  </div>
                </div>
                <div style={{ background: C.surface, borderRadius: 8, padding: 12, marginBottom: 14, fontSize: 13, color: C.subtle }}>
                  <strong style={{ color: C.text }}>{t(lang,"issue")}:</strong> {b.description}
                </div>
                {b.maintenance_notes && (
                  <div style={{ background: C.blue+"11", border: `1px solid ${C.blue}33`, borderRadius: 8, padding: 12, marginBottom: 14, fontSize: 13, color: C.subtle }}>
                    <strong style={{ color: C.blue }}>🔧 {t(lang,"resolvedBy")} {b.resolved_by}:</strong> {b.maintenance_notes}
                  </div>
                )}
                <UpdatesLog updates={b.updates} lang={lang} />
                {b.status !== "Resolved" && (
                  <div style={{ marginBottom: 14 }}>
                    <Btn small variant="secondary" onClick={() => setUpdateTarget({ item: b, table: "breakdown_reports" })}>📝 {t(lang,"addUpdate")}</Btn>
                  </div>
                )}
                {b.status === "Pending Supervisor Approval" && isSupervisor && (
                  <BreakdownApprovalStep breakdown={b} userRole={userRole} lang={lang} onApproved={(updated) => setBreakdowns(prev => prev.map(x => x.id===updated.id?updated:x))} />
                )}
                {b.status === "Pending Operator Confirmation" && (
                  <BreakdownOperatorConfirm breakdown={b} userRole={userRole} lang={lang} onConfirmed={(updated) => setBreakdowns(prev => prev.map(x => x.id===updated.id?updated:x))} />
                )}
                {b.status === "Resolved" && b.supervisor_approved_by && (
                  <div style={{ background: C.green+"11", border: `1px solid ${C.green}33`, borderRadius: 8, padding: 12, marginBottom: 14, fontSize: 12, color: C.green }}>
                    ✅ Supervisor: {b.supervisor_approved_by} {b.operator_confirmed_by && ` · ${t(lang,"confirmedBy")}: ${b.operator_confirmed_by}`}
                  </div>
                )}
                {(b.status === "Open" || b.status === "Acknowledged") && isMaintenance && (
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {b.status === "Open" && <Btn onClick={() => acknowledge(b)} color={C.blue}>{t(lang,"acknowledge")}</Btn>}
                    <Btn onClick={() => setResolveItem(b)} color={C.green}>{t(lang,"markResolved")}</Btn>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ))}

      {/* Issues List */}
      {activeView === "issues" && (
        loading ? <Spinner lang={lang} /> : filteredIssues.length === 0 ? (
          <div style={{ textAlign: "center", padding: 40, color: C.muted, fontSize: 13 }}>{t(lang,"noIssuesFound")}</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {filteredIssues.map(issue => {
              const isResolved = issue.status === "Resolved";
              const isAcknowledged = issue.status === "Acknowledged";
              return (
                <div key={issue.id} style={{ background: C.card, border: `1px solid ${isResolved?C.green+"44":isAcknowledged?C.blue+"44":C.yellow+"44"}`, borderRadius: 10, padding: 20 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 10, marginBottom: 12 }}>
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                        <span style={{ fontSize: 18 }}>{isResolved?"✅":isAcknowledged?"👁":"⚠️"}</span>
                        <div style={{ fontSize: 15, fontWeight: 700, color: C.text }}>{issue.asset_name}</div>
                      </div>
                      <div style={{ fontSize: 12, color: C.muted }}>{issue.site} · {t(lang,"reportedBy")} {issue.reported_by} · {fmtDateTime(issue.reported_at)}</div>
                      <div style={{ fontSize: 12, marginTop: 4, display: "flex", alignItems: "center", gap: 6 }}>
                        <span style={{ color: issue.assignee?C.blue:C.muted }}>👷 {t(lang,"assignee")}: {issue.assignee||t(lang,"unassigned")}</span>
                        {isSupervisor && <button onClick={() => { setAssigningItem({ item: issue, table: "issue_reports" }); setAssigneeInput(issue.assignee||"— Unassigned —"); }} style={{ background: "none", border: "none", color: C.accent, cursor: "pointer", fontSize: 11 }}>✏️</button>}
                      </div>
                      {isAcknowledged && issue.acknowledged_by && (
                        <div style={{ fontSize: 12, color: C.blue, marginTop: 4 }}>👁 {t(lang,"acknowledged")}: {issue.acknowledged_by}</div>
                      )}
                    </div>
                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <Badge label={issue.severity} color={SEVERITY_COLORS[issue.severity]||C.muted} />
                      <Badge label={issue.status} color={statusColor(issue.status)} />
                      <div style={{ background: C.green+"22", color: C.green, border: `1px solid ${C.green}44`, borderRadius: 4, padding: "2px 8px", fontSize: 10, fontWeight: 700 }}>RUNNING</div>
                      <button onClick={() => exportIssuePDF(issue)} title={t(lang,"exportPDF")} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 13, padding: "4px 8px" }}>📄</button>
                    </div>
                  </div>
                  <div style={{ background: C.surface, borderRadius: 8, padding: 12, marginBottom: 12, fontSize: 13, color: C.subtle }}>
                    <strong style={{ color: C.text }}>{t(lang,"issue")}:</strong> {issue.description}
                  </div>
                  {issue.work_order_id && (
                    <div style={{ fontSize: 12, color: C.blue, marginBottom: 12 }}>📋 {t(lang,"workOrders")}: {issue.work_order_id}</div>
                  )}
                  <UpdatesLog updates={issue.updates} lang={lang} />
                  {issue.status !== "Resolved" && (
                    <div style={{ marginBottom: 12 }}>
                      <Btn small variant="secondary" onClick={() => setUpdateTarget({ item: issue, table: "issue_reports" })}>📝 {t(lang,"addUpdate")}</Btn>
                    </div>
                  )}
                  {issue.status === "Pending Supervisor Approval" && isSupervisor && (
                    <IssueApprovalStep issue={issue} userRole={userRole} lang={lang} onApproved={(updated) => setIssues(prev => prev.map(x => x.id===updated.id?updated:x))} />
                  )}
                  {issue.status === "Pending Operator Confirmation" && (
                    <IssueOperatorConfirm issue={issue} userRole={userRole} lang={lang} onConfirmed={(updated) => setIssues(prev => prev.map(x => x.id===updated.id?updated:x))} />
                  )}
                  {issue.status === "Resolved" && issue.supervisor_approved_by && (
                    <div style={{ background: C.green+"11", border: `1px solid ${C.green}33`, borderRadius: 8, padding: 12, marginBottom: 12, fontSize: 12, color: C.green }}>
                      ✅ Supervisor: {issue.supervisor_approved_by}{issue.operator_confirmed_by && ` · ${t(lang,"confirmedBy")}: ${issue.operator_confirmed_by}`}
                    </div>
                  )}
                  {(issue.status === "Open" || issue.status === "Acknowledged") && (userRole.role === "maintenance" || userRole.role === "engineer" || userRole.role === "admin") && (
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      {issue.status === "Open" && <Btn onClick={() => acknowledgeIssue(issue)} color={C.blue}>{t(lang,"acknowledge")}</Btn>}
                      <PasswordConfirm lang={lang} actionLabel={t(lang,"markResolved")} onConfirmed={() => resolveIssue(issue)} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
       )
      )}
    </div>
  );
}

// ─── CIL CHECKLIST MODAL ─────────────────────────────────────────────────────
function ChecklistModal({ asset, workOrderId, onClose, lang, userRole }) {
  const [items, setItems] = useState([]);
  const [responses, setResponses] = useState({});
  const [executionId, setExecutionId] = useState(null);
  const [executionStatus, setExecutionStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [executedBy, setExecutedBy] = useState(userRole?.name || userRole?.email || "");
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);
  const [filterFreq, setFilterFreq] = useState("All");
  const isCompleted = executionStatus === "Completed";

  useEffect(() => { loadChecklist(); }, []);

  const loadChecklist = async () => {
    setLoading(true);
    const { data: checklists } = await supabase.from("checklists").select("id").limit(1);
    if (!checklists?.length) { setLoading(false); return; }
    const { data: checkItems } = await supabase.from("checklist_items").select("*").eq("checklist_id", checklists[0].id).order("item_number");
    setItems(checkItems || []);
    const now = new Date();
    const { data: existing } = await supabase.from("checklist_executions").select("*").eq("asset_id", asset.id).eq("month", now.getMonth()+1).eq("year", now.getFullYear()).limit(1);
    if (existing?.length) {
      setExecutionId(existing[0].id);
      setExecutionStatus(existing[0].status);
      setExecutedBy(existing[0].executed_by || "");
      const { data: resps } = await supabase.from("checklist_responses").select("*").eq("execution_id", existing[0].id);
      const respMap = {};
      resps?.forEach(r => { respMap[r.item_id] = r; });
      setResponses(respMap);
    }
    setLoading(false);
  };

  const startExecution = async () => {
    if (!executedBy) { setError(t(lang,"technicianName")); return; }
    const now = new Date();
    const execId = uid("EXC");
    const { data: checklists } = await supabase.from("checklists").select("id").limit(1);
    await supabase.from("checklist_executions").insert([{ id: execId, checklist_id: checklists[0].id, asset_id: asset.id, asset_name: asset.name, work_order_id: workOrderId||null, executed_by: executedBy, execution_date: TODAY, month: now.getMonth()+1, year: now.getFullYear(), status: "In Progress" }]);
    setExecutionId(execId);
  };

  const setResponse = async (itemId, result, notes="") => {
    if (!executionId || isCompleted) return;
    const existing = responses[itemId];
    if (existing) {
      await supabase.from("checklist_responses").update({ result, notes }).eq("id", existing.id);
      setResponses(prev => ({ ...prev, [itemId]: { ...existing, result, notes } }));
    } else {
      const record = { id: uid("RSP"), execution_id: executionId, item_id: itemId, result, notes };
      await supabase.from("checklist_responses").insert([record]);
      setResponses(prev => ({ ...prev, [itemId]: record }));
    }
  };

  const complete = async () => {
    if (!executionId || isCompleted) return;
    setSaving(true); setError(null);
    const filtered = filterFreq === "All" ? items : items.filter(i => i.frequency === filterFreq);
    const answeredInFilter = filtered.filter(i => responses[i.id]).length;
    if (answeredInFilter < filtered.length) {
      if (!window.confirm(`${filtered.length - answeredInFilter} items not yet answered. Complete anyway?`)) { setSaving(false); return; }
    }
    const { error: execErr } = await supabase.from("checklist_executions").update({ status: "Completed" }).eq("id", executionId);
    if (execErr) { setError(execErr.message); setSaving(false); return; }
    setExecutionStatus("Completed");
    const passCount = Object.values(responses).filter(r => r.result==="PASS").length;
    const failCount = Object.values(responses).filter(r => r.result==="FAIL").length;
    const naCount = Object.values(responses).filter(r => r.result==="N/A").length;
    const defects = items.filter(i => responses[i.id]?.result==="FAIL").map(i => `- ${i.item_en}: ${responses[i.id]?.notes||"No notes"}`).join("\n");
    const description = `CIL Checklist completed by ${executedBy}\n\nResults: ${passCount} PASS · ${failCount} FAIL · ${naCount} N/A\n${defects ? `\nDefects:\n${defects}` : "\nNo defects found."}`;
    const logRecord = { id: uid("LOG"), asset_id: asset.id, asset_name: asset.name, log_type: "Preventive Maintenance", title: `CIL Checklist — ${new Date().toLocaleString("default", { month: "long", year: "numeric" })}`, description, performed_by: executedBy, vendor: null, start_date: TODAY, end_date: TODAY, cost: null, status: "In Progress", approval_status: "Pending", work_order_id: workOrderId || null, checklist_execution_id: executionId, downtime_start: null, downtime_end: null, downtime_hours: null };
    const { error: logErr } = await supabase.from("maintenance_logs").insert([logRecord]);
    if (logErr) { setError(logErr.message); setSaving(false); return; }
    if (workOrderId) {
      const { error: woErr } = await supabase.from("work_orders").update({ status: "Awaiting Approval" }).eq("id", workOrderId);
      if (woErr) { setError(woErr.message); setSaving(false); return; }
    }
    logAudit({ entityType: "checklist_execution", entityId: executionId, entityLabel: asset.name, action: "closed", performedBy: executedBy||userRole?.name, performedByRole: userRole?.role, details: `${passCount} PASS · ${failCount} FAIL · ${naCount} N/A`, site: asset.location });
    setSuccess(`${t(lang,"checklistCompleted")} ${failCount > 0 ? `⚠️ ${failCount} FAIL` : "✅"} — Sent for supervisor approval.`);
    setSaving(false);
  };

  const filteredItems = filterFreq === "All" ? items : items.filter(i => i.frequency === filterFreq);
  const answeredCount = filteredItems.filter(i => responses[i.id]).length;
  const failCount = filteredItems.filter(i => responses[i.id]?.result==="FAIL").length;
  const passCount = filteredItems.filter(i => responses[i.id]?.result==="PASS").length;

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 2000, padding: 16, overflowY: "auto" }}>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, width: "100%", maxWidth: 860, marginTop: 20, marginBottom: 20 }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
          <div>
            <div style={{ fontSize: 17, fontWeight: 700, color: C.text }}>{t(lang,"cilChecklist")} — {asset.name}</div>
            <div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{asset.category} · {asset.location} · {fmtDate(TODAY)}</div>
          </div>
          <button onClick={onClose} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 18, padding: "2px 10px" }}>✕</button>
        </div>
        <div style={{ padding: "14px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", gap: 16, flexWrap: "wrap", alignItems: "center" }}>
          <div style={{ flex: 1 }}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: C.muted, marginBottom: 6 }}>
              <span>{t(lang,"progress")}: {answeredCount}/{filteredItems.length}</span>
              <span style={{ color: failCount > 0 ? C.red : C.green }}>{failCount} FAIL · {passCount} PASS</span>
            </div>
            <div style={{ background: C.border, borderRadius: 4, height: 8 }}>
              <div style={{ background: failCount > 0 ? C.accent : C.green, width: `${filteredItems.length > 0 ? (answeredCount/filteredItems.length)*100 : 0}%`, height: 8, borderRadius: 4, transition: "width 0.3s" }} />
            </div>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            {["All","D","W","F","M"].map(f => (
              <button key={f} onClick={() => setFilterFreq(f)} style={{ background: filterFreq===f?(FREQ_COLORS[f]||C.accent):C.surface, color: filterFreq===f?"#fff":C.muted, border: `1px solid ${filterFreq===f?(FREQ_COLORS[f]||C.accent):C.border}`, borderRadius: 6, padding: "4px 10px", fontSize: 11, fontWeight: 700, cursor: "pointer" }}>
                {f==="All"?t(lang,"all"):FREQ_LABELS[f]}
              </button>
            ))}
          </div>
        </div>
        <div style={{ padding: 24 }}>
          <ErrBanner msg={error} onDismiss={() => setError(null)} />
          <OkBanner msg={success} onDismiss={() => setSuccess(null)} />
          {isCompleted && (
            <div style={{ background: C.green+"11", border: `1px solid ${C.green}44`, borderRadius: 10, padding: 16, marginBottom: 20, fontSize: 13, color: C.green }}>
              ✅ This month's checklist was already completed by {executedBy}. Responses below are read-only.
            </div>
          )}
          {!executionId && (
            <div style={{ background: C.surface, border: `1px solid ${C.accent}44`, borderRadius: 10, padding: 20, marginBottom: 20 }}>
              <div style={{ fontSize: 13, color: C.accent, fontWeight: 700, marginBottom: 12, textTransform: "uppercase" }}>{t(lang,"startChecklist")}</div>
              <div style={{ display: "flex", gap: 12, alignItems: "flex-end", flexWrap: "wrap" }}>
                <div style={{ flex: 1, minWidth: 200 }}>
                  <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase" }}>{t(lang,"technicianName")}</div>
                  <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px", color: C.text, fontSize: 14 }}>{executedBy || "—"}</div>
                </div>
                <Btn onClick={startExecution}>{t(lang,"start")}</Btn>
              </div>
            </div>
          )}
          {loading ? <Spinner lang={lang} /> : (
            <div>
              {["Cleaning","Safety","Inspection","Lubrication"].map(cat => {
                const catItems = filteredItems.filter(i => i.category===cat);
                if (!catItems.length) return null;
                return (
                  <div key={cat} style={{ marginBottom: 24 }}>
                    <div style={{ fontSize: 13, fontWeight: 700, color: C.text, marginBottom: 12, display: "flex", alignItems: "center", gap: 8 }}>
                      <span>{CAT_ICONS[cat]}</span> {cat} <span style={{ fontSize: 11, color: C.muted, fontWeight: 400 }}>({catItems.length})</span>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      {catItems.map(item => {
                        const resp = responses[item.id];
                        const result = resp?.result;
                        return (
                          <div key={item.id} style={{ background: result==="PASS"?C.green+"11":result==="FAIL"?C.red+"11":C.surface, border: `1px solid ${result==="PASS"?C.green+"44":result==="FAIL"?C.red+"44":C.border}`, borderRadius: 8, padding: "12px 16px" }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
                              <div style={{ flex: 1 }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                                  <span style={{ fontSize: 11, color: C.muted, fontFamily: "monospace" }}>#{item.item_number}</span>
                                  <span style={{ background: FREQ_COLORS[item.frequency]+"22", color: FREQ_COLORS[item.frequency], border: `1px solid ${FREQ_COLORS[item.frequency]}44`, borderRadius: 4, padding: "1px 6px", fontSize: 10, fontWeight: 700 }}>{item.frequency_label}</span>
                                </div>
                                <div style={{ fontSize: 14, color: C.text, fontWeight: 600 }}>{item.item_en}</div>
                                <div style={{ fontSize: 12, color: C.muted, marginTop: 2, direction: "rtl", textAlign: "right" }}>{item.item_ar}</div>
                              </div>
                              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                                {executionId && !isCompleted ? (
                                  <>
                                    <button onClick={() => setResponse(item.id,"PASS")} style={{ background: result==="PASS"?C.green:"transparent", color: result==="PASS"?"#fff":C.green, border: `2px solid ${C.green}`, borderRadius: 6, padding: "6px 14px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>✓ PASS</button>
                                    <button onClick={() => setResponse(item.id,"FAIL")} style={{ background: result==="FAIL"?C.red:"transparent", color: result==="FAIL"?"#fff":C.red, border: `2px solid ${C.red}`, borderRadius: 6, padding: "6px 14px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>✗ FAIL</button>
                                    <button onClick={() => setResponse(item.id,"N/A")} style={{ background: result==="N/A"?C.muted:"transparent", color: result==="N/A"?"#fff":C.muted, border: `2px solid ${C.muted}44`, borderRadius: 6, padding: "6px 10px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>N/A</button>
                                  </>
                                ) : isCompleted ? (
                                  result ? <Badge label={result} color={result==="PASS"?C.green:result==="FAIL"?C.red:C.muted} /> : <span style={{ fontSize: 12, color: C.muted }}>—</span>
                                ) : <span style={{ fontSize: 12, color: C.muted }}>{t(lang,"startChecklist")}</span>}
                              </div>
                            </div>
                            {result==="FAIL" && executionId && (
                              <div style={{ marginTop: 10 }}>
                                <textarea value={resp?.notes||""} onChange={e => setResponse(item.id,"FAIL",e.target.value)} readOnly={isCompleted} rows={2} style={{ width: "100%", background: C.card, border: `1px solid ${C.red}44`, borderRadius: 6, padding: "8px 10px", color: C.text, fontSize: 13, boxSizing: "border-box", resize: "vertical" }} />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
              {executionId && !isCompleted && (
                <div style={{ marginTop: 20, display: "flex", justifyContent: "flex-end", gap: 10 }}>
                  {failCount > 0 && <div style={{ fontSize: 13, color: C.red }}>⚠️ {failCount} FAIL</div>}
                  <Btn onClick={complete} disabled={saving} color={C.green}>{saving ? t(lang,"completing") : `✓ ${t(lang,"completeChecklist")}`}</Btn>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── MAINTENANCE LOG MODAL ────────────────────────────────────────────────────
function ApprovalSection({ log, lang, userRole, onApproved, onRejected }) {
  const [rejectionNotes, setRejectionNotes] = useState("");
  const [showReject, setShowReject] = useState(false);
  const [showSign, setShowSign] = useState(false);
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [sigError, setSigError] = useState(null);

  const approve = async () => {
    if (!password) { setSigError(t(lang,"enterPasswordToApprove")); return; }
    setSaving(true);
    const { data: sessionData } = await supabase.auth.getSession();
    const email = sessionData?.session?.user?.email;
    const { error: authErr } = await supabase.auth.signInWithPassword({ email, password });
    if (authErr) { setSigError(t(lang,"incorrectPassword")); setSaving(false); return; }

    await supabase.from("maintenance_logs").update({ approval_status: "Approved", approved_by: userRole?.name || "", approved_at: new Date().toISOString(), approved_signature: userRole?.name, status: "Completed" }).eq("id", log.id);
    const { data: updated } = await supabase.from("maintenance_logs").select("*").eq("id", log.id).single();

    // Close linked work order
    if (log.work_order_id) {
      await supabase.from("work_orders").update({ status: "Completed" }).eq("id", log.work_order_id);
    }

    // Note: spare parts on this log have their own supervisor -> engineer approval
    // chain (see the Spare Parts Approval section on the work order) and deduct
    // their own stock at that point — approving the log itself doesn't touch stock.
    logAudit({ entityType: "maintenance_log", entityId: log.id, entityLabel: log.title||log.asset_name, action: "approved", performedBy: userRole?.name, performedByRole: userRole?.role, details: `Performed by: ${log.performed_by||"—"} (${log.performer_role||"—"})` });
    onApproved(updated || { ...log, approval_status: "Approved", approved_by: userRole?.name, status: "Completed" });
    setSaving(false);
  };

  const reject = async () => {
    if (!rejectionNotes) return;
    setSaving(true);
    await supabase.from("maintenance_logs").update({ approval_status: "Rejected", rejection_notes: rejectionNotes, status: "In Progress" }).eq("id", log.id);
    if (log.work_order_id) {
      await supabase.from("work_orders").update({ status: "In Progress", status_note: `Rejected: ${rejectionNotes}` }).eq("id", log.work_order_id);
    }
    logAudit({ entityType: "maintenance_log", entityId: log.id, entityLabel: log.title||log.asset_name, action: "rejected", performedBy: userRole?.name, performedByRole: userRole?.role, details: rejectionNotes });
    onRejected({ ...log, approval_status: "Rejected", rejection_notes: rejectionNotes, status: "In Progress" });
    setShowReject(false);
    setSaving(false);
  };

  return (
    <div style={{ marginTop: 12, background: C.yellow+"11", border: `1px solid ${C.yellow}44`, borderRadius: 8, padding: 14 }}>
      <div style={{ fontSize: 12, color: C.yellow, fontWeight: 700, marginBottom: 10 }}>⏳ {t(lang,"pendingApproval")}</div>
      {!showReject && !showSign ? (
        <div style={{ display: "flex", gap: 8 }}>
          <Btn onClick={() => setShowSign(true)} color={C.green}>{t(lang,"approveLog")}</Btn>
          <Btn onClick={() => setShowReject(true)} variant="danger">{t(lang,"rejectLog")}</Btn>
        </div>
      ) : showSign ? (
        <div>
          <div style={{ fontSize: 12, color: C.subtle, marginBottom: 8 }}>{t(lang,"enterPasswordToApprove")}:</div>
          <Input label={t(lang,"confirmPassword")} value={password} type="password" onChange={v => { setPassword(v); setSigError(null); }} placeholder="••••••••" />
          {sigError && <div style={{ color: C.red, fontSize: 12, marginTop: 6 }}>{sigError}</div>}
          <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
            <Btn onClick={approve} disabled={saving || !password} color={C.green}>{saving ? "Verifying..." : "✓ Confirm & Approve"}</Btn>
            <Btn variant="secondary" onClick={() => { setShowSign(false); setPassword(""); setSigError(null); }}>{t(lang,"cancel")}</Btn>
          </div>
        </div>
      ) : (
        <div>
          <Textarea label={t(lang,"rejectionNotes")} value={rejectionNotes} onChange={setRejectionNotes} placeholder="Explain what needs to be corrected..." />
          <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
            <Btn onClick={reject} disabled={saving||!rejectionNotes} color={C.red}>{t(lang,"rejectLog")}</Btn>
            <Btn variant="secondary" onClick={() => setShowReject(false)}>{t(lang,"cancel")}</Btn>
          </div>
        </div>
      )}
    </div>
  );
}
function MaintenanceModal({ asset, onClose, isAdmin, isSupervisor, isMaintenance, isEngineer, vendors, lang, userRole }) {
  const [logs, setLogs] = useState([]);
  const [loadingLogs, setLoadingLogs] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [showPartForm, setShowPartForm] = useState(null);
  const [showChecklist, setShowChecklist] = useState(false);
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);
  const [saving, setSaving] = useState(false);
  const [rejectingPart, setRejectingPart] = useState(null);
  const [rejectReason, setRejectReason] = useState("");
  const [finalCostInputs, setFinalCostInputs] = useState({});
  const [expandedLog, setExpandedLog] = useState(null);
  const [parts, setParts] = useState({});
  const [showCatalog, setShowCatalog] = useState(false);
  const [catalogParts, setCatalogParts] = useState([]);
  const [catalogForm, setCatalogForm] = useState({ part_name: "", part_number: "", supplier: "", unit_cost: "", stock_quantity: "", min_stock_level: "1", notes: "" });
  const [showCatalogForm, setShowCatalogForm] = useState(false);
  const cf = (k) => (v) => setCatalogForm(p => ({ ...p, [k]: v }));

  useEffect(() => { loadCatalog(); }, [asset.id]);

  const loadCatalog = async () => {
    const asset = (assets||[]).find(a => a.name === wo.asset);
    // Load model parts by category/site even if no specific asset found
    const [assetPartsRes, modelPartsRes] = await Promise.all([
      asset ? supabase.from("asset_parts").select("*").eq("asset_id", asset.id).order("part_name") : Promise.resolve({ data: [] }),
      asset?.model
        ? supabase.from("model_parts").select("*").eq("model", asset.model).order("part_name")
        : wo.asset
        ? supabase.from("model_parts").select("*").order("part_name").limit(50)
        : Promise.resolve({ data: [] }),
    ]);
    const assetParts = assetPartsRes.data || [];
    const modelParts = (modelPartsRes.data || []).map(p => ({ ...p, _id: p.id, id: `mdl-${p.id}`, model_part_id: p.id, isModelLevel: true }));
    const merged = [...assetParts];
    modelParts.forEach(mp => { if (!merged.find(ap => ap.part_name === mp.part_name)) merged.push(mp); });
    setCatalogParts(merged);
  };

  const saveCatalogPart = async () => {
    if (!catalogForm.part_name) return;
    const record = { id: uid("PRT"), asset_id: asset.id, asset_name: asset.name, part_name: catalogForm.part_name, part_number: catalogForm.part_number||null, supplier: catalogForm.supplier||null, unit_cost: parseFloat(catalogForm.unit_cost)||0, stock_quantity: parseFloat(catalogForm.stock_quantity)||0, min_stock_level: parseFloat(catalogForm.min_stock_level)||1, notes: catalogForm.notes||null };
    await supabase.from("asset_parts").insert([record]);
    setCatalogParts(prev => [...prev, record]);
    setCatalogForm({ part_name: "", part_number: "", supplier: "", unit_cost: "", stock_quantity: "", min_stock_level: "1", notes: "" });
    setShowCatalogForm(false);
  };

  const deleteCatalogPart = async (id) => {
    await supabase.from("asset_parts").delete().eq("id", id);
    setCatalogParts(prev => prev.filter(p => p.id !== id));
  };

  const updateStock = async (partId, newQty) => {
    await supabase.from("asset_parts").update({ stock_quantity: newQty }).eq("id", partId);
    setCatalogParts(prev => prev.map(p => p.id===partId?{...p,stock_quantity:newQty}:p));
  };
  const vendorOptions = ["— None —", ...vendors.filter(v => v.status==="Active").map(v => v.name)];
  const [form, setForm] = useState({ log_type: "Preventive Maintenance", title: "", description: "", performed_by: "", vendor: "", start_date: TODAY, end_date: "", cost: "", status: "Completed", downtime_start: "", downtime_end: "" });
  const [partForm, setPartForm] = useState({ part_name: "", part_number: "", quantity: "1", unit_cost: "", supplier: "", asset_part_id: null });
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));
  const pf = (k) => (v) => setPartForm(p => ({ ...p, [k]: v }));

  useEffect(() => { loadLogs(); }, [asset.id]);

  const loadLogs = async () => {
    setLoadingLogs(true);
    const { data } = await supabase.from("maintenance_logs").select("*").eq("asset_id", asset.id).order("start_date", { ascending: false });
    setLogs(data || []);
    setLoadingLogs(false);
  };

  const loadParts = async (logId) => {
    const { data } = await supabase.from("spare_parts").select("*").eq("log_id", logId);
    setParts(prev => ({ ...prev, [logId]: data || [] }));
  };

  const toggleLog = (logId) => {
    setExpandedLog(expandedLog===logId ? null : logId);
    if (!parts[logId]) loadParts(logId);
  };

  const submitLog = async () => {
    if (!form.title) { setError(t(lang,"title")); return; }
    setSaving(true); setError(null);
    const needsApproval = userRole?.role === "maintenance" || userRole?.role === "supervisor";
    const record = { id: uid("LOG"), asset_id: asset.id, asset_name: asset.name, log_type: form.log_type, title: form.title, description: form.description, performed_by: form.performed_by, performer_role: userRole?.role||null, vendor: form.vendor==="— None —"?null:form.vendor||null, start_date: form.start_date||null, end_date: form.end_date||null, cost: form.cost?parseFloat(form.cost):null, status: needsApproval ? "In Progress" : "Completed", approval_status: needsApproval ? "Pending" : "Approved", approved_by: needsApproval ? null : userRole?.name, approved_at: needsApproval ? null : new Date().toISOString(), downtime_start: form.downtime_start||null, downtime_end: form.downtime_end||null, downtime_hours: (form.downtime_start && form.downtime_end) ? Math.round((new Date(form.downtime_end) - new Date(form.downtime_start)) / (1000 * 60 * 60)) : null };
    const { error: err } = await supabase.from("maintenance_logs").insert([record]);
    if (err) { setError(err.message); } else { setSuccess(t(lang,"saving")); setLogs(prev => [record,...prev]); setForm({ log_type: "Preventive Maintenance", title: "", description: "", performed_by: "", vendor: "", start_date: TODAY, end_date: "", cost: "", status: "Completed", downtime_start: "", downtime_end: "" }); setShowForm(false); }
    setSaving(false);
  };

  const submitPart = async (logId) => {
    if (!partForm.part_name) { setError(t(lang,"partName")); return; }
    setSaving(true); setError(null);
    const qty = parseFloat(partForm.quantity)||1;
    const unitCost = parseFloat(partForm.unit_cost)||0;
    // Clean asset_part_id — strip mdl- prefix for model-level parts since they don't exist in asset_parts
    const rawPartId = partForm.asset_part_id;
    const isModelLevel = rawPartId && String(rawPartId).startsWith("mdl-");
    const cleanPartId = isModelLevel ? null : rawPartId || null;
    const now = new Date().toISOString();
    let approvalStatus = "Pending", approvedBy = null, approvedAt = null, fulfillmentType = null;
    if (isEngineer) {
      let stockAvailable = null;
      if (cleanPartId) { const { data: ap } = await supabase.from("asset_parts").select("stock_quantity").eq("id", cleanPartId).single(); stockAvailable = ap ? (ap.stock_quantity||0) : null; }
      fulfillmentType = stockAvailable !== null && stockAvailable >= qty ? "Stock" : "Order";
      approvalStatus = "Approved"; approvedBy = userRole?.name; approvedAt = now;
    }
    const record = { id: uid("PRT"), log_id: logId, asset_id: asset.id, part_name: partForm.part_name, part_number: partForm.part_number||null, quantity: qty, unit_cost: unitCost, total_cost: qty*unitCost, supplier: partForm.supplier||null, asset_part_id: cleanPartId,
      approval_status: approvalStatus, approved_by: approvedBy, approved_at: approvedAt, fulfillment_type: fulfillmentType };
    const { error: err } = await supabase.from("spare_parts").insert([record]);
    if (err) { setError(err.message); } else {
      setSuccess("✓"); setParts(prev => ({ ...prev, [logId]: [...(prev[logId]||[]),record] })); setPartForm({ part_name: "", part_number: "", quantity: "1", unit_cost: "", supplier: "", asset_part_id: null }); setShowPartForm(null);
      if (fulfillmentType==="Stock" && cleanPartId) {
        const { data: ap } = await supabase.from("asset_parts").select("stock_quantity").eq("id", cleanPartId).single();
        if (ap) await supabase.from("asset_parts").update({ stock_quantity: Math.max(0,(ap.stock_quantity||0)-qty) }).eq("id", cleanPartId);
      }
    }
    setSaving(false);
  };

  const approvePart = async (part, logId, finalUnitCost, fulfillment) => {
    setSaving(true); setError(null);
    if (fulfillment === "Stock") {
      const stockAvailable = part.asset_part_id ? (await supabase.from("asset_parts").select("stock_quantity").eq("id", part.asset_part_id).single()).data?.stock_quantity ?? null : null;
      if (stockAvailable === null || stockAvailable < part.quantity) { setError(t(lang,"insufficientStock")); setSaving(false); return; }
    }
    const now = new Date().toISOString();
    const unitCost = parseFloat(finalUnitCost)||0;
    const totalCost = unitCost * part.quantity;
    const { error: err } = await supabase.from("spare_parts").update({ approval_status: "Approved", approved_by: userRole?.name, approved_at: now, unit_cost: unitCost, total_cost: totalCost, fulfillment_type: fulfillment, rejection_reason: null }).eq("id", part.id);
    if (err) { setError(err.message); } else {
      setParts(prev => ({ ...prev, [logId]: prev[logId].map(p => p.id===part.id ? { ...p, approval_status: "Approved", approved_by: userRole?.name, approved_at: now, unit_cost: unitCost, total_cost: totalCost, fulfillment_type: fulfillment } : p) }));
      logAudit({ entityType: "stock_adjustment", entityId: part.id, entityLabel: part.part_name, action: "approved", performedBy: userRole?.name, performedByRole: userRole?.role, details: `${fulfillment} · ${part.quantity} × $${unitCost}` });
      if (fulfillment === "Stock" && part.asset_part_id) {
        const { data: ap } = await supabase.from("asset_parts").select("stock_quantity").eq("id", part.asset_part_id).single();
        if (ap) await supabase.from("asset_parts").update({ stock_quantity: Math.max(0,(ap.stock_quantity||0)-part.quantity) }).eq("id", part.asset_part_id);
      }
    }
    setSaving(false);
  };

  const rejectPart = async (part, logId, reason) => {
    setSaving(true); setError(null);
    const { error: err } = await supabase.from("spare_parts").update({ approval_status: "Rejected", rejection_reason: reason||null }).eq("id", part.id);
    if (err) { setError(err.message); } else {
      setParts(prev => ({ ...prev, [logId]: prev[logId].map(p => p.id===part.id ? { ...p, approval_status: "Rejected", rejection_reason: reason||null } : p) }));
      logAudit({ entityType: "stock_adjustment", entityId: part.id, entityLabel: part.part_name, action: "rejected", performedBy: userRole?.name, performedByRole: userRole?.role, details: reason||null });
    }
    setSaving(false);
  };

  const deletePart = async (partId, logId) => { await supabase.from("spare_parts").delete().eq("id", partId); setParts(prev => ({ ...prev, [logId]: prev[logId].filter(p => p.id!==partId) })); };
  const deleteLog = async (logId) => { await supabase.from("spare_parts").delete().eq("log_id", logId); await supabase.from("maintenance_logs").delete().eq("id", logId); setLogs(prev => prev.filter(l => l.id!==logId)); };
  const totalCost = logs.reduce((s,l) => s+(l.cost||0), 0);

  return (
    <>
      {showChecklist && <ChecklistModal asset={asset} lang={lang} userRole={userRole} onClose={() => setShowChecklist(false)} />}
      <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 1000, padding: 16, overflowY: "auto" }}>
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, width: "100%", maxWidth: 820, marginTop: 20, marginBottom: 20 }}>
          <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
            <div><div style={{ fontSize: 17, fontWeight: 700, color: C.text }}>{asset.name}</div><div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{asset.category} · {asset.location}</div></div>
            <button onClick={onClose} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 18, padding: "2px 10px" }}>✕</button>
          </div>
          <div style={{ padding: "14px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", gap: 12, flexWrap: "wrap" }}>
            {[["📋",logs.length,t(lang,"totalLogs"),C.blue],["💰",fmt(totalCost),"Total Cost",C.accent],["🔧",logs[0]?.start_date?fmtDate(logs[0].start_date):t(lang,"never"),t(lang,"lastMaintenance"),C.green],["⚙️",asset.pm_frequency?`Every ${asset.pm_frequency} mo.`:"—",t(lang,"pmFrequencyLabel"),C.yellow]].map(([icon,val,label,color]) => (
              <div key={label} style={{ background: C.surface, borderRadius: 8, padding: "10px 16px", flex: "1 1 130px", borderLeft: `3px solid ${color}` }}>
                <div style={{ fontSize: 16 }}>{icon}</div><div style={{ fontSize: 18, fontWeight: 800, color: C.text, fontFamily: "monospace" }}>{val}</div><div style={{ fontSize: 11, color: C.muted }}>{label}</div>
              </div>
            ))}
          </div>
          <div style={{ padding: 24 }}>
            <ErrBanner msg={error} onDismiss={() => setError(null)} />
            <OkBanner msg={success} onDismiss={() => setSuccess(null)} />
            <div style={{ display: "flex", gap: 10, marginBottom: 20, flexWrap: "wrap" }}>
              <div style={{ fontSize: 12, color: C.muted, padding: "8px 0" }}>📋 {t(lang,"maintenanceHistory")} — {t(lang,"readOnly")}</div>
            </div>
            <div style={{ fontSize: 14, fontWeight: 700, color: C.text, marginBottom: 14 }}>{t(lang,"maintenanceHistory")}</div>
            {loadingLogs ? <Spinner lang={lang} /> : logs.length===0 ? (
              <div style={{ textAlign: "center", padding: 40, color: C.muted, fontSize: 13 }}>{t(lang,"noMaintenanceRecords")}</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {logs.map(log => (
                  <div key={log.id} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, overflow: "hidden" }}>
                    <div onClick={() => toggleLog(log.id)} style={{ padding: "12px 16px", cursor: "pointer", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <span style={{ fontSize: 18 }}>{log.log_type==="Preventive Maintenance"?"🔧":log.log_type==="Corrective Repair"?"🔨":log.log_type==="Inspection"?"🔍":log.log_type==="Overhaul"?"⚙️":"🔩"}</span>
                        <div><div style={{ fontSize: 14, fontWeight: 700, color: C.text }}>{log.title}</div><div style={{ fontSize: 11, color: C.muted }}>{fmtDate(log.start_date)}{log.performed_by?` · ${log.performed_by}`:""}{log.vendor?` · ${log.vendor}`:""}</div></div>
                      </div>
                      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        <Badge label={log.log_type} color={statusColor(log.log_type)} />
                        <Badge label={log.status} color={statusColor(log.status)} />
                        {log.approval_status === "Pending" && <Badge label={t(lang,"pendingApproval")} color={C.yellow} />}
                        {log.approval_status === "Approved" && <Badge label={t(lang,"approved")} color={C.green} />}
                        {log.approval_status === "Rejected" && <Badge label={t(lang,"rejected")} color={C.red} />}
                        {log.cost>0 && <span style={{ fontSize: 12, color: C.accent, fontWeight: 700 }}>{fmt(log.cost)}</span>}
                        <span style={{ color: C.muted }}>{expandedLog===log.id?"▲":"▼"}</span>
                      </div>
                    </div>
                    {expandedLog===log.id && (
                      <div style={{ padding: "0 16px 16px", borderTop: `1px solid ${C.border}` }}>
                        {log.description && <div style={{ marginTop: 12, padding: 12, background: C.card, borderRadius: 8, fontSize: 13, color: C.subtle, lineHeight: 1.6 }}>{log.description}</div>}
                        {(log.downtime_start || log.downtime_end) && (
                          <div style={{ marginTop: 12, background: C.red+"11", border: `1px solid ${C.red}33`, borderRadius: 8, padding: "12px 16px", display: "flex", gap: 20, flexWrap: "wrap" }}>
                            <div><div style={{ fontSize: 10, color: C.muted, textTransform: "uppercase" }}>⛔ {t(lang,"downtimeStart")}</div><div style={{ fontSize: 13, color: C.red, fontWeight: 700, marginTop: 2 }}>{fmtDate(log.downtime_start)||"—"}</div></div>
                            <div style={{ fontSize: 20, color: C.muted, alignSelf: "center" }}>→</div>
                            <div><div style={{ fontSize: 10, color: C.muted, textTransform: "uppercase" }}>✅ {t(lang,"backToOperationLabel")}</div><div style={{ fontSize: 13, color: C.green, fontWeight: 700, marginTop: 2 }}>{fmtDate(log.downtime_end)||"—"}</div></div>
                            {log.downtime_hours && <div><div style={{ fontSize: 10, color: C.muted, textTransform: "uppercase" }}>⏱ {t(lang,"totalDowntimeLabel")}</div><div style={{ fontSize: 13, color: C.yellow, fontWeight: 700, marginTop: 2 }}>{formatDowntime(log.downtime_hours)}</div></div>}
                          </div>
                        )}
                        <div style={{ marginTop: 14 }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                            <div style={{ fontSize: 13, fontWeight: 700, color: C.text }}>{t(lang,"spareParts")}</div>
                            {isMaintenance && <Btn small onClick={() => setShowPartForm(showPartForm===log.id?null:log.id)}>{t(lang,"addPart")}</Btn>}
                          </div>
                          {showPartForm===log.id && (
                            <div style={{ background: C.card, border: `1px solid ${C.accent}44`, borderRadius: 8, padding: 14, marginBottom: 12 }}>
                              {catalogParts.length > 0 && (
                                <div style={{ marginBottom: 10 }}>
                                  <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase" }}>{t(lang,"selectFromCatalog")}</div>
                                  <select onChange={e => {
                                    const found = catalogParts.find(p => p.id === e.target.value);
                                    if (found) setPartForm({ part_name: found.part_name, part_number: found.part_number||"", quantity: "1", unit_cost: String(found.unit_cost||""), supplier: found.supplier||"", asset_part_id: found.id });
                                  }} style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "9px", color: C.text, fontSize: 13 }}>
                                    <option value="">{t(lang,"selectFromCatalog")}</option>
                                    {catalogParts.map(p => <option key={p.id} value={p.id}>{p.part_name} {p.part_number?`(${p.part_number})`:""} — ${p.unit_cost} {p.stock_quantity<=p.min_stock_level?`⚠️ ${p.stock_quantity} left`:""}</option>)}
                                  </select>
                                </div>
                              )}
                              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
                                <Input label={t(lang,"partName")} value={partForm.part_name} onChange={pf("part_name")} />
                                <Input label={t(lang,"partNumber")} value={partForm.part_number} onChange={pf("part_number")} />
                                <Input label={t(lang,"quantity")} value={partForm.quantity} onChange={pf("quantity")} type="number" />
                                <Input label={t(lang,"unitCost")} value={partForm.unit_cost} onChange={pf("unit_cost")} type="number" />
                                <Input label={t(lang,"supplier")} value={partForm.supplier} onChange={pf("supplier")} />
                              </div>
                              <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                                <Btn small onClick={() => submitPart(log.id)} disabled={saving}>{t(lang,"save")}</Btn>
                                <Btn small variant="secondary" onClick={() => setShowPartForm(null)}>{t(lang,"cancel")}</Btn>
                              </div>
                            </div>
                          )}
                          {parts[log.id]?.length > 0 ? (
                            <div style={{ overflowX: "auto" }}>
                              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                                <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
                                  {[t(lang,"partName"),t(lang,"partNumber"),t(lang,"quantity"),"Unit","Total",t(lang,"supplier"),t(lang,"partApproval"),...(isAdmin?[""]:[])].map(h => <th key={h} style={{ textAlign: "left", padding: "6px 10px", color: C.muted, fontWeight: 600, fontSize: 11, textTransform: "uppercase" }}>{h}</th>)}
                                </tr></thead>
                                <tbody>
                                  {parts[log.id].map(part => ([
                                    <tr key={part.id} style={{ borderBottom: rejectingPart===part.id?"none":`1px solid ${C.border}22` }}>
                                      <td style={{ padding: "8px 10px", color: C.text, fontWeight: 600 }}>{part.part_name}</td>
                                      <td style={{ padding: "8px 10px", color: C.subtle, fontFamily: "monospace", fontSize: 11 }}>{part.part_number||"—"}</td>
                                      <td style={{ padding: "8px 10px", color: C.subtle }}>{part.quantity}</td>
                                      <td style={{ padding: "8px 10px", color: C.subtle }}>{part.unit_cost?`$${part.unit_cost}`:"—"}</td>
                                      <td style={{ padding: "8px 10px", color: C.accent, fontWeight: 700 }}>{part.total_cost?`$${part.total_cost}`:"—"}</td>
                                      <td style={{ padding: "8px 10px", color: C.subtle }}>{part.supplier||"—"}</td>
                                      <td style={{ padding: "8px 10px" }}>
                                        <Badge label={part.approval_status==="Approved"?`${t(lang,"approved")}${part.fulfillment_type?` · ${part.fulfillment_type==="Stock"?t(lang,"fulfilledFromStock"):t(lang,"toBeOrdered")}`:""}`:part.approval_status==="Rejected"?t(lang,"rejected"):t(lang,"pendingApproval")} color={part.approval_status==="Approved"?C.green:part.approval_status==="Rejected"?C.red:C.yellow} />
                                        {isEngineer && part.approval_status==="Pending" && (
                                          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6, minWidth: 150 }}>
                                            <input value={finalCostInputs[part.id] ?? part.unit_cost ?? ""} onChange={e => setFinalCostInputs(prev => ({ ...prev, [part.id]: e.target.value }))} type="number" placeholder={t(lang,"unitCostLabel")}
                                              style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "5px 8px", color: C.text, fontSize: 12 }} />
                                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "flex-start" }}>
                                              {part.asset_part_id && (
                                                <PasswordConfirm lang={lang} actionLabel={`✓ ${t(lang,"useStock")}`} color={C.green} disabled={saving} onConfirmed={() => approvePart(part, log.id, finalCostInputs[part.id] ?? part.unit_cost, "Stock")} />
                                              )}
                                              <Btn small onClick={() => approvePart(part, log.id, finalCostInputs[part.id] ?? part.unit_cost, "Order")} disabled={saving} color={C.blue}>📦 {t(lang,"orderPart")}</Btn>
                                              <Btn small variant="danger" onClick={() => { setRejectingPart(part.id); setRejectReason(""); }}>✕ {t(lang,"reject")}</Btn>
                                            </div>
                                          </div>
                                        )}
                                      </td>
                                      {isAdmin && <td style={{ padding: "8px 10px" }}><Btn small variant="danger" onClick={() => deletePart(part.id, log.id)}>{t(lang,"del")}</Btn></td>}
                                    </tr>,
                                    rejectingPart===part.id ? (
                                      <tr key={part.id+"-reject"} style={{ borderBottom: `1px solid ${C.border}22` }}>
                                        <td colSpan={isAdmin?8:7} style={{ padding: "0 10px 10px" }}>
                                          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                                            <input value={rejectReason} onChange={e => setRejectReason(e.target.value)} placeholder={t(lang,"rejectionReasonPlaceholder")}
                                              style={{ flex: 1, background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "6px 10px", color: C.text, fontSize: 12 }} />
                                            <Btn small variant="danger" onClick={() => { rejectPart(part, log.id, rejectReason); setRejectingPart(null); }} disabled={saving}>{t(lang,"confirm")}</Btn>
                                            <Btn small variant="secondary" onClick={() => setRejectingPart(null)}>{t(lang,"cancel")}</Btn>
                                          </div>
                                        </td>
                                      </tr>
                                    ) : null
                                  ]))}
                                  <tr style={{ borderTop: `1px solid ${C.border}` }}>
                                    <td colSpan={4} style={{ padding: "8px 10px", color: C.muted, fontSize: 11 }}>Total</td>
                                    <td style={{ padding: "8px 10px", color: C.accent, fontWeight: 700 }}>${parts[log.id].reduce((s,p) => s+(p.total_cost||0),0).toLocaleString()}</td>
                                    <td colSpan={isAdmin?2:1} />
                                  </tr>
                                </tbody>
                              </table>
                            </div>
                          ) : <div style={{ fontSize: 12, color: C.muted }}>{t(lang,"noSpareParts")}</div>}
                        </div>
                        {/* Approval section — a supervisor's own submission needs Engineer+ (never a fellow supervisor) */}
                        {log.approval_status === "Pending" && (log.performer_role === "supervisor" ? isEngineer : isSupervisor) && (
                          <ApprovalSection log={log} lang={lang} userRole={userRole} onApproved={(updated) => { setLogs(prev => prev.map(l => l.id===updated.id?updated:l)); loadLogs(); }} onRejected={(updated) => { setLogs(prev => prev.map(l => l.id===updated.id?updated:l)); loadLogs(); }} />
                        )}
                        {log.approval_status === "Pending" && log.performer_role === "supervisor" && !isEngineer && (
                          <div style={{ marginTop: 12, fontSize: 12, color: C.yellow }}>⏳ {t(lang,"awaitingEngineerApproval")}</div>
                        )}
                        {log.approval_status === "Approved" && log.approved_by && (
                          <div style={{ marginTop: 12, background: C.green+"11", border: `1px solid ${C.green}33`, borderRadius: 8, padding: "10px 14px", fontSize: 12, color: C.green }}>
                            ✅ {t(lang,"approvedBy")} <strong>{log.approved_by}</strong> · {log.approved_at ? fmtDateTime(log.approved_at) : ""}
                          </div>
                        )}
                        {log.approval_status === "Rejected" && log.rejection_notes && (
                          <div style={{ marginTop: 12, background: C.red+"11", border: `1px solid ${C.red}33`, borderRadius: 8, padding: "10px 14px", fontSize: 12, color: C.red }}>
                            ❌ {t(lang,"rejected")}: {log.rejection_notes}
                          </div>
                        )}
                        {isAdmin && <div style={{ marginTop: 12, display: "flex", justifyContent: "flex-end" }}><Btn small variant="danger" onClick={() => deleteLog(log.id)}>{t(lang,"deleteLog")}</Btn></div>}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

function LoginScreen({ lang }) {
  const [mode, setMode] = useState("email"); // "email" | "phone"
  const [identifier, setIdentifier] = useState(""); const [password, setPassword] = useState("");
  const [error, setError] = useState(null); const [loading, setLoading] = useState(false);
  const signIn = async () => {
    if (!identifier || !password) { setError(t(lang,"enterEmail")); return; }
    setLoading(true); setError(null);
    const email = mode === "phone" ? `${identifier.replace(/\D/g,"")}@facility-command.local` : identifier;
    try {
      const res = await fetch("https://evwsdzqgvrwbjusjmrdc.supabase.co/functions/v1/secure-login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "apikey": import.meta.env.VITE_SUPABASE_ANON_KEY, "Authorization": `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}` },
        body: JSON.stringify({ email, password }),
      });
      const result = await res.json();
      if (!res.ok) { setError(result.error || t(lang,"signInFailed")); setLoading(false); return; }
      const { error: sessErr } = await supabase.auth.setSession({ access_token: result.access_token, refresh_token: result.refresh_token });
      if (sessErr) setError(sessErr.message);
    } catch {
      setError(t(lang,"signInServiceUnreachable"));
    }
    setLoading(false);
  };
  return (
    <div style={{ minHeight: "100vh", background: C.bg, display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "'DM Sans', sans-serif", padding: 16 }}>
      <div style={{ width: "100%", maxWidth: 400 }}>
        <div style={{ textAlign: "center", marginBottom: 32 }}>
          <div style={{ background: C.accent, borderRadius: 12, width: 56, height: 56, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 28, margin: "0 auto 16px" }}>🏭</div>
          <div style={{ fontFamily: "monospace", fontSize: 20, letterSpacing: 3, color: C.text, fontWeight: 800 }}>{t(lang,"appName")}</div>
          <div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{t(lang,"appSub")}</div>
        </div>
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, padding: 24 }}>
          <div style={{ fontSize: 16, fontWeight: 700, color: C.text, marginBottom: 20 }}>{t(lang,"qrSignIn")}</div>
          <ErrBanner msg={error} onDismiss={() => setError(null)} />
          <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
            {["email","phone"].map(m => (
              <button key={m} onClick={() => { setMode(m); setIdentifier(""); }} style={{ flex: 1, background: mode===m?C.accent:C.surface, color: mode===m?"#fff":C.muted, border: `1px solid ${mode===m?C.accent:C.border}`, borderRadius: 6, padding: "8px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
                {m==="email"?t(lang,"email"):t(lang,"phone")}
              </button>
            ))}
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            {mode === "phone"
              ? <Input label={t(lang,"phone")} value={identifier} onChange={setIdentifier} type="tel" placeholder="01012345678" />
              : <Input label={t(lang,"enterEmail")} value={identifier} onChange={setIdentifier} type="email" />}
            <Input label={t(lang,"enterPassword")} value={password} onChange={setPassword} type="password" />
            <button onClick={signIn} disabled={loading} style={{ background: C.accent, color: "#fff", border: "none", borderRadius: 6, padding: "12px", fontSize: 15, fontWeight: 700, cursor: loading?"not-allowed":"pointer", opacity: loading?0.7:1 }}>
              {loading ? t(lang,"signingIn") : t(lang,"signIn")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function WorkOrderPhotosModal({ workOrder, onClose, lang }) {
  const [photos, setPhotos] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);

  useEffect(() => { loadPhotos(); }, [workOrder.id]);

  const loadPhotos = async () => {
    const { data } = await supabase.storage.from("work-order-photos").list(workOrder.id);
    if (data) {
      const urls = data.map(file => ({ name: file.name, url: supabase.storage.from("work-order-photos").getPublicUrl(`${workOrder.id}/${file.name}`).data.publicUrl }));
      setPhotos(urls);
    }
  };

  const uploadPhoto = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    if (file.size > 5 * 1024 * 1024) { setError("Max 5MB"); return; }
    setUploading(true); setError(null);
    const fileName = `${Date.now()}-${file.name}`;
    const { error: err } = await supabase.storage.from("work-order-photos").upload(`${workOrder.id}/${fileName}`, file);
    if (err) { setError(err.message); } else { setSuccess("✓"); await loadPhotos(); }
    setUploading(false);
  };

  const deletePhoto = async (name) => {
    await supabase.storage.from("work-order-photos").remove([`${workOrder.id}/${name}`]);
    setPhotos(prev => prev.filter(p => p.name !== name));
  };

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 1000, padding: 16, overflowY: "auto" }}>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, width: "100%", maxWidth: 720, marginTop: 20, marginBottom: 20 }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
          <div><div style={{ fontSize: 17, fontWeight: 700, color: C.text }}>📷 {t(lang,"photos")} — {workOrder.title}</div><div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{workOrder.asset}</div></div>
          <button onClick={onClose} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 18, padding: "2px 10px" }}>✕</button>
        </div>
        <div style={{ padding: 24 }}>
          <ErrBanner msg={error} onDismiss={() => setError(null)} />
          <OkBanner msg={success} onDismiss={() => setSuccess(null)} />
          <div style={{ marginBottom: 24 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 8, background: C.accent, color: "#fff", borderRadius: 6, padding: "10px 20px", fontSize: 13, fontWeight: 700, cursor: uploading?"not-allowed":"pointer", opacity: uploading?0.7:1 }}>
              {uploading ? "⏳..." : "📷 Upload"}
              <input type="file" accept="image/*" onChange={uploadPhoto} style={{ display: "none" }} disabled={uploading} />
            </label>
          </div>
          {photos.length === 0 ? (
            <div style={{ textAlign: "center", padding: 40, color: C.muted, fontSize: 13, border: `2px dashed ${C.border}`, borderRadius: 10 }}>No photos yet.</div>
          ) : (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 14 }}>
              {photos.map(photo => (
                <div key={photo.name} style={{ background: C.surface, borderRadius: 10, overflow: "hidden", border: `1px solid ${C.border}` }}>
                  <img src={photo.url} alt={photo.name} style={{ width: "100%", height: 160, objectFit: "cover", display: "block", cursor: "pointer" }} onClick={() => window.open(photo.url, "_blank")} />
                  <div style={{ padding: "8px 12px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <div style={{ fontSize: 11, color: C.muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 140 }}>{photo.name}</div>
                    <Btn small variant="danger" onClick={() => deletePhoto(photo.name)}>{t(lang,"del")}</Btn>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
function WOMaintenanceModal({ wo, onClose, isAdmin, isSupervisor, isMaintenance, isEngineer, technicians, userRole, lang, vendors, assets }) {
  const [logs, setLogs] = useState([]);
  const [actionPlan, setActionPlan] = useState(wo.action_plan || "");
  const [targetDate, setTargetDate] = useState(wo.target_date || "");
  const [editingPlan, setEditingPlan] = useState(false);
  const [savingPlan, setSavingPlan] = useState(false);
  const [assignee, setAssignee] = useState(wo.assignee || "");
  const [editingAssignee, setEditingAssignee] = useState(false);
  const [savingAssignee, setSavingAssignee] = useState(false);
  const [rejectingPart, setRejectingPart] = useState(null);
  const [rejectReason, setRejectReason] = useState("");
  const [finalCostInputs, setFinalCostInputs] = useState({});
  const [parts, setParts] = useState({});
  const [catalogParts, setCatalogParts] = useState([]);
  const [loadingLogs, setLoadingLogs] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [showPartForm, setShowPartForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);
  const [expandedLog, setExpandedLog] = useState(null);
  const [showChecklist, setShowChecklist] = useState(false);
  const vendorOptions = ["— None —",...(vendors||[]).filter(v => v.status==="Active").map(v => v.name)];
  const [form, setForm] = useState({ log_type: "Corrective Repair", title: wo.title, description: "", performed_by: userRole?.name||"", vendor: "", start_date: TODAY, end_date: TODAY, cost: "", downtime_start: "", downtime_end: "" });
  const [partForm, setPartForm] = useState({ part_name: "", part_number: "", quantity: "1", unit_cost: "", supplier: "", asset_part_id: null, model_part_id: null });
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));
  const pf = (k) => (v) => setPartForm(p => ({ ...p, [k]: v }));

  useEffect(() => { loadLogs(); loadCatalog(); }, []);

  const loadLogs = async () => {
    setLoadingLogs(true);
    const { data } = await supabase.from("maintenance_logs").select("*").eq("asset_name", wo.asset).order("start_date", { ascending: false });
    setLogs(data || []);
    setLoadingLogs(false);
  };

  const loadCatalog = async () => {
    const asset = (assets||[]).find(a => a.name === wo.asset);
    if (!asset) return;
    const [assetPartsRes, modelPartsRes] = await Promise.all([
      supabase.from("asset_parts").select("*").eq("asset_id", asset.id).order("part_name"),
      asset.model ? supabase.from("model_parts").select("*").eq("model", asset.model).order("part_name") : Promise.resolve({ data: [] }),
    ]);
    const assetParts = assetPartsRes.data || [];
    const modelParts = (modelPartsRes.data || []).map(p => ({ ...p, _id: p.id, id: `mdl-${p.id}`, model_part_id: p.id, isModelLevel: true }));
    const merged = [...assetParts];
    modelParts.forEach(mp => { if (!merged.find(ap => ap.part_name === mp.part_name)) merged.push(mp); });
    setCatalogParts(merged);
  };

  const loadParts = async (logId) => {
    const { data } = await supabase.from("spare_parts").select("*").eq("log_id", logId);
    setParts(prev => ({ ...prev, [logId]: data || [] }));
  };

  const toggleLog = (logId) => {
    setExpandedLog(expandedLog===logId?null:logId);
    if (!parts[logId]) loadParts(logId);
  };

  const savePlan = async () => {
    setSavingPlan(true); setError(null);
    const { error: err } = await supabase.from("work_orders").update({ action_plan: actionPlan||null, target_date: targetDate||null }).eq("id", wo.id);
    if (err) { setError(err.message); } else { setEditingPlan(false); }
    setSavingPlan(false);
  };

  const saveAssignee = async () => {
    setSavingAssignee(true); setError(null);
    const { error: err } = await supabase.from("work_orders").update({ assignee: assignee||null }).eq("id", wo.id);
    if (err) { setError(err.message); } else {
      setEditingAssignee(false);
      if (assignee && assignee !== wo.assignee) await notifyAssignee(assignee, `${t(lang,"assignedToWO")}: ${wo.title} (${wo.id})`, wo.id);
    }
    setSavingAssignee(false);
  };

  const submitLog = async () => {
    if (!form.title) { setError(t(lang,"title")); return; }
    setSaving(true); setError(null);
    const needsApproval = userRole?.role === "maintenance" || userRole?.role === "supervisor";
    const asset = (assets||[]).find(a => a.name === wo.asset);
    const record = { id: uid("LOG"), asset_id: asset?.id||null, asset_name: wo.asset, log_type: form.log_type, title: form.title, description: form.description, performed_by: form.performed_by, performer_role: userRole?.role||null, vendor: form.vendor==="— None —"?null:form.vendor||null, start_date: form.start_date||null, end_date: form.end_date||null, cost: form.cost?parseFloat(form.cost):null, status: needsApproval?"In Progress":"Completed", approval_status: needsApproval?"Pending":"Approved", approved_by: needsApproval?null:userRole?.name, approved_at: needsApproval?null:new Date().toISOString(), downtime_start: form.downtime_start||null, downtime_end: form.downtime_end||null, downtime_hours: (form.downtime_start&&form.downtime_end)?Math.round((new Date(form.downtime_end)-new Date(form.downtime_start))/(1000*60*60)):null };
    const { error: err } = await supabase.from("maintenance_logs").insert([record]);
    if (err) { setError(err.message); } else {
      setLogs(prev => [record,...prev]);
      setSuccess(needsApproval ? t(lang,"approvalRequired") : t(lang,"saveLog"));
      setForm({ log_type: "Corrective Repair", title: wo.title, description: "", performed_by: userRole?.name||"", vendor: "", start_date: TODAY, end_date: TODAY, cost: "", downtime_start: "", downtime_end: "" });
      setShowForm(false);
    }
    setSaving(false);
  };

  const submitPart = async (logId) => {
    if (!partForm.part_name) { setError(t(lang,"partName")); return; }
    setSaving(true); setError(null);
    const qty = parseFloat(partForm.quantity)||1;
    const unitCost = parseFloat(partForm.unit_cost)||0;
    const rawId = partForm.asset_part_id;
    const isModelLevel = rawId && String(rawId).startsWith("mdl-");
    const cleanAssetPartId = isModelLevel ? null : rawId || null;
    const cleanModelPartId = partForm.model_part_id || null;
    const assetForPart = (assets||[]).find(a => a.name === wo.asset);
    // Maintenance and supervisor both just request — engineer/admin gives the one final approval.
    // An engineer/admin adding it themselves is the final word already, so it auto-approves,
    // fulfilled from stock if there's enough on hand, otherwise flagged to be ordered.
    const now = new Date().toISOString();
    let approvalStatus = "Pending", approvedBy = null, approvedAt = null, fulfillmentType = null;
    if (isEngineer) {
      const stockAvailable = await getPartStock(cleanModelPartId, cleanAssetPartId);
      fulfillmentType = stockAvailable !== null && stockAvailable >= qty ? "Stock" : "Order";
      approvalStatus = "Approved"; approvedBy = userRole?.name; approvedAt = now;
    }
    const record = { id: uid("PRT"), log_id: logId, asset_id: assetForPart?.id||null, part_name: partForm.part_name, part_number: partForm.part_number||null, quantity: qty, unit_cost: unitCost, total_cost: qty*unitCost, supplier: partForm.supplier||null, asset_part_id: cleanAssetPartId, model_part_id: cleanModelPartId,
      approval_status: approvalStatus, approved_by: approvedBy, approved_at: approvedAt, fulfillment_type: fulfillmentType };
    const { error: err } = await supabase.from("spare_parts").insert([record]);
    if (err) { setError(err.message); } else {
      setSuccess("✓");
      setParts(prev => ({ ...prev, [logId]: [...(prev[logId]||[]),record] }));
      setPartForm({ part_name: "", part_number: "", quantity: "1", unit_cost: "", supplier: "", asset_part_id: null, model_part_id: null });
      setShowPartForm(null);
      setLogs(prev => prev.map(l => l.id===logId ? { ...l, cost: (l.cost||0) + (qty*unitCost) } : l));
      if (fulfillmentType==="Stock") await deductPartStock(cleanModelPartId, cleanAssetPartId, qty);
    }
    setSaving(false);
  };

  const getPartStock = async (modelPartId, assetPartId) => {
    if (modelPartId) {
      const { data: mp } = await supabase.from("model_parts").select("stock_quantity").eq("id", modelPartId).single();
      return mp ? (mp.stock_quantity||0) : null;
    }
    if (assetPartId) {
      const { data: ap } = await supabase.from("asset_parts").select("stock_quantity").eq("id", assetPartId).single();
      return ap ? (ap.stock_quantity||0) : null;
    }
    return null; // new/uncatalogued part — nothing to check
  };

  const deductPartStock = async (modelPartId, assetPartId, qty) => {
    if (modelPartId) {
      const { data: mp } = await supabase.from("model_parts").select("stock_quantity").eq("id", modelPartId).single();
      if (mp) await supabase.from("model_parts").update({ stock_quantity: Math.max(0,(mp.stock_quantity||0)-qty) }).eq("id", modelPartId);
    }
    if (assetPartId) {
      const { data: ap } = await supabase.from("asset_parts").select("stock_quantity").eq("id", assetPartId).single();
      if (ap) await supabase.from("asset_parts").update({ stock_quantity: Math.max(0,(ap.stock_quantity||0)-qty) }).eq("id", assetPartId);
    }
  };

  // Engineer/admin final approval — sets the confirmed cost and decides fulfillment.
  const approvePart = async (part, logId, finalUnitCost, fulfillment) => {
    setSaving(true); setError(null);
    if (fulfillment === "Stock") {
      const stockAvailable = await getPartStock(part.model_part_id, part.asset_part_id);
      if (stockAvailable === null || stockAvailable < part.quantity) {
        setError(t(lang,"insufficientStock")); setSaving(false); return;
      }
    }
    const now = new Date().toISOString();
    const unitCost = parseFloat(finalUnitCost)||0;
    const totalCost = unitCost * part.quantity;
    const { error: err } = await supabase.from("spare_parts").update({ approval_status: "Approved", approved_by: userRole?.name, approved_at: now, unit_cost: unitCost, total_cost: totalCost, fulfillment_type: fulfillment, rejection_reason: null }).eq("id", part.id);
    if (err) { setError(err.message); } else {
      setParts(prev => ({ ...prev, [logId]: prev[logId].map(p => p.id===part.id ? { ...p, approval_status: "Approved", approved_by: userRole?.name, approved_at: now, unit_cost: unitCost, total_cost: totalCost, fulfillment_type: fulfillment } : p) }));
      setLogs(prev => prev.map(l => l.id===logId ? { ...l, cost: (l.cost||0) - (part.total_cost||0) + totalCost } : l));
      if (fulfillment === "Stock") await deductPartStock(part.model_part_id, part.asset_part_id, part.quantity);
    }
    setSaving(false);
  };

  const rejectPart = async (part, logId, reason) => {
    setSaving(true); setError(null);
    const { error: err } = await supabase.from("spare_parts").update({ approval_status: "Rejected", rejection_reason: reason||null }).eq("id", part.id);
    if (err) { setError(err.message); } else {
      setParts(prev => ({ ...prev, [logId]: prev[logId].map(p => p.id===part.id ? { ...p, approval_status: "Rejected", rejection_reason: reason||null } : p) }));
    }
    setSaving(false);
  };

  const deletePart = async (partId, logId) => { await supabase.from("spare_parts").delete().eq("id", partId); setParts(prev => ({ ...prev, [logId]: prev[logId].filter(p => p.id!==partId) })); };
  const totalCost = logs.reduce((s,l) => s+(l.cost||0),0);

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 1000, padding: 16, overflowY: "auto" }}>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, width: "100%", maxWidth: 860, marginTop: 20, marginBottom: 20 }}>
        {/* Header */}
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
          <div>
            <div style={{ fontSize: 17, fontWeight: 700, color: C.text }}>{wo.title}</div>
            <div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{wo.asset} · {wo.site} · {wo.category}</div>
          </div>
          <button onClick={onClose} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 18, padding: "2px 10px" }}>✕</button>
        </div>

        {/* Stats */}
        <div style={{ padding: "14px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", gap: 12, flexWrap: "wrap" }}>
          {[["📋",logs.length,t(lang,"totalLogs"),C.blue],["💰",`$${totalCost.toLocaleString()}`,t(lang,"totalCost"),C.accent],["🔧",logs[0]?.start_date?fmtDate(logs[0].start_date):t(lang,"never"),t(lang,"lastMaintenance"),C.green],["⏳",logs.filter(l=>l.approval_status==="Pending").length,t(lang,"pendingApproval"),C.yellow]].map(([icon,val,label,color]) => (
            <div key={label} style={{ background: C.surface, borderRadius: 8, padding: "10px 16px", flex: "1 1 120px", borderLeft: `3px solid ${color}` }}>
              <div style={{ fontSize: 16 }}>{icon}</div><div style={{ fontSize: 18, fontWeight: 800, color: C.text, fontFamily: "monospace" }}>{val}</div><div style={{ fontSize: 11, color: C.muted }}>{label}</div>
            </div>
          ))}
        </div>

        <div style={{ padding: 24 }}>
          <ErrBanner msg={error} onDismiss={() => setError(null)} />
          <OkBanner msg={success} onDismiss={() => setSuccess(null)} />

          {/* Action Plan */}
          <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: 16, marginBottom: 20 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: editingPlan?12:0 }}>
              <div style={{ fontSize: 12, color: C.muted, textTransform: "uppercase", fontWeight: 700 }}>📋 {t(lang,"actionPlan")}</div>
              {isMaintenance && !editingPlan && (
                <button onClick={() => setEditingPlan(true)} style={{ background: "none", border: "none", color: C.accent, cursor: "pointer", fontSize: 12 }}>{t(lang,"edit")}</button>
              )}
            </div>
            {editingPlan ? (
              <div>
                <Textarea label={t(lang,"actionPlan")} value={actionPlan} onChange={setActionPlan} placeholder={t(lang,"actionPlanPlaceholder")} />
                <div style={{ marginTop: 10 }}>
                  <Input label={t(lang,"targetCompletion")} value={targetDate} onChange={setTargetDate} type="date" />
                </div>
                <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                  <Btn small onClick={savePlan} disabled={savingPlan}>{savingPlan?t(lang,"saving"):t(lang,"save")}</Btn>
                  <Btn small variant="secondary" onClick={() => { setActionPlan(wo.action_plan||""); setTargetDate(wo.target_date||""); setEditingPlan(false); }}>{t(lang,"cancel")}</Btn>
                </div>
              </div>
            ) : (
              <div>
                <div style={{ fontSize: 13, color: actionPlan?C.subtle:C.muted, marginTop: 8, whiteSpace: "pre-wrap" }}>{actionPlan || "—"}</div>
                {targetDate && <div style={{ fontSize: 12, color: C.muted, marginTop: 6 }}>🎯 {t(lang,"targetCompletion")}: {fmtDate(targetDate)}</div>}
              </div>
            )}
          </div>

          {/* Technician Assignment */}
          <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: 16, marginBottom: 20 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: editingAssignee?12:0 }}>
              <div style={{ fontSize: 12, color: C.muted, textTransform: "uppercase", fontWeight: 700 }}>👷 {t(lang,"assignee")}</div>
              {isSupervisor && !editingAssignee && (
                <button onClick={() => setEditingAssignee(true)} style={{ background: "none", border: "none", color: C.accent, cursor: "pointer", fontSize: 12 }}>{t(lang,"edit")}</button>
              )}
            </div>
            {editingAssignee ? (
              <div>
                <select value={assignee} onChange={e => setAssignee(e.target.value)} style={{ width: "100%", background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "9px", color: C.text, fontSize: 13 }}>
                  <option value="">{t(lang,"unassigned")}</option>
                  {(technicians||[]).map(tc => <option key={tc.name} value={tc.name}>{tc.name}{tc.role==="engineer"?` (${t(lang,"engineerRole")})`:""}</option>)}
                </select>
                <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                  <Btn small onClick={saveAssignee} disabled={savingAssignee}>{savingAssignee?t(lang,"saving"):t(lang,"save")}</Btn>
                  <Btn small variant="secondary" onClick={() => { setAssignee(wo.assignee||""); setEditingAssignee(false); }}>{t(lang,"cancel")}</Btn>
                </div>
              </div>
            ) : (
              <div style={{ fontSize: 13, color: assignee?C.subtle:C.muted, marginTop: 8 }}>{assignee || t(lang,"unassigned")}</div>
            )}
          </div>

          {/* Add Log Button */}
          <div style={{ marginBottom: 20, display: "flex", gap: 10, flexWrap: "wrap" }}>
            <Btn onClick={() => setShowForm(v => !v)}>{t(lang,"addMaintenanceLog")}</Btn>
            {wo.category === "MHE" && (assets||[]).find(a => a.name === wo.asset) && (
              <button onClick={() => setShowChecklist(true)} style={{ background: C.blue+"22", color: C.blue, border: `1px solid ${C.blue}44`, borderRadius: 6, padding: "8px 16px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>{t(lang,"runCILChecklist")}</button>
            )}
          </div>

          {/* Log Form */}
          {showForm && (
            <div style={{ background: C.surface, border: `1px solid ${C.accent}44`, borderRadius: 10, padding: 20, marginBottom: 20 }}>
              <div style={{ color: C.accent, fontWeight: 700, marginBottom: 14, fontSize: 13, textTransform: "uppercase" }}>{t(lang,"newMaintenanceLog")}</div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
                <Sel label={t(lang,"type")} value={form.log_type} onChange={f("log_type")} options={LOG_TYPES} />
                <Input label={t(lang,"title")} value={form.title} onChange={f("title")} />
                <Input label={t(lang,"performedBy")} value={form.performed_by} onChange={f("performed_by")} />
                <Sel label={t(lang,"vendor")} value={form.vendor} onChange={f("vendor")} options={vendorOptions} />
                <Input label={t(lang,"startDate")} value={form.start_date} onChange={f("start_date")} type="date" />
                <Input label={t(lang,"endDate")} value={form.end_date} onChange={f("end_date")} type="date" />
                <Input label={t(lang,"totalCost")} value={form.cost} onChange={f("cost")} type="number" />
                <Sel label={t(lang,"status")} value={form.status||"Completed"} onChange={f("status")} options={LOG_STATUSES} />
                <Input label={t(lang,"downtimeStart")} value={form.downtime_start} onChange={f("downtime_start")} type="date" />
                <Input label={t(lang,"backToOperationLabel")} value={form.downtime_end} onChange={f("downtime_end")} type="date" />
              </div>
              <div style={{ marginTop: 12 }}><Textarea label={t(lang,"descriptionNotes")} value={form.description} onChange={f("description")} /></div>
              {userRole?.role === "maintenance" && (
                <div style={{ marginTop: 10, background: C.yellow+"11", border: `1px solid ${C.yellow}33`, borderRadius: 6, padding: "8px 12px", fontSize: 12, color: C.yellow }}>
                  ⏳ {t(lang,"approvalRequired")} — {t(lang,"pendingApproval")}
                </div>
              )}
              <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
                <Btn onClick={submitLog} disabled={saving}>{saving?t(lang,"saving"):t(lang,"saveLog")}</Btn>
                <Btn variant="secondary" onClick={() => setShowForm(false)}>{t(lang,"cancel")}</Btn>
              </div>
            </div>
          )}

          {/* Logs List */}
          <div style={{ fontSize: 14, fontWeight: 700, color: C.text, marginBottom: 14 }}>{t(lang,"maintenanceHistory")}</div>
          {loadingLogs ? <Spinner lang={lang} /> : logs.length===0 ? (
            <div style={{ textAlign: "center", padding: 40, color: C.muted, fontSize: 13 }}>{t(lang,"noMaintenanceRecords")}</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {logs.map(log => (
                <div key={log.id} style={{ background: C.surface, border: `1px solid ${log.approval_status==="Pending"?C.yellow+"44":log.approval_status==="Rejected"?C.red+"44":C.border}`, borderRadius: 10, overflow: "hidden" }}>
                  <div onClick={() => toggleLog(log.id)} style={{ padding: "12px 16px", cursor: "pointer", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      <span style={{ fontSize: 18 }}>{log.log_type==="Preventive Maintenance"?"🔧":log.log_type==="Corrective Repair"?"🔨":log.log_type==="Inspection"?"🔍":log.log_type==="Overhaul"?"⚙️":"🔩"}</span>
                      <div><div style={{ fontSize: 14, fontWeight: 700, color: C.text }}>{log.title}</div><div style={{ fontSize: 11, color: C.muted }}>{fmtDate(log.start_date)}{log.performed_by?` · ${log.performed_by}`:""}</div></div>
                    </div>
                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <Badge label={log.log_type} color={statusColor(log.log_type)} />
                      {log.approval_status==="Pending" && <Badge label={t(lang,"pendingApproval")} color={C.yellow} />}
                      {log.approval_status==="Approved" && <Badge label={t(lang,"approved")} color={C.green} />}
                      {log.approval_status==="Rejected" && <Badge label={t(lang,"rejected")} color={C.red} />}
                      {log.cost>0 && <span style={{ fontSize: 12, color: C.accent, fontWeight: 700 }}>${log.cost}</span>}
                      <span style={{ color: C.muted }}>{expandedLog===log.id?"▲":"▼"}</span>
                    </div>
                  </div>
                  {expandedLog===log.id && (
                    <div style={{ padding: "0 16px 16px", borderTop: `1px solid ${C.border}` }}>
                      {log.description && <div style={{ marginTop: 12, padding: 12, background: C.card, borderRadius: 8, fontSize: 13, color: C.subtle, lineHeight: 1.6 }}>{log.description}</div>}

                      {/* Spare Parts */}
                      <div style={{ marginTop: 14 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                          <div style={{ fontSize: 13, fontWeight: 700, color: C.text }}>{t(lang,"spareParts")}</div>
                          <Btn small onClick={() => setShowPartForm(showPartForm===log.id?null:log.id)}>{t(lang,"addPart")}</Btn>
                        </div>
                        {showPartForm===log.id && (
                          <div style={{ background: C.card, border: `1px solid ${C.accent}44`, borderRadius: 8, padding: 14, marginBottom: 12 }}>
                            {catalogParts.length>0 && (
                              <div style={{ marginBottom: 10 }}>
                                <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase" }}>{t(lang,"selectFromCatalog")}</div>
                                <select onChange={e => {
                                  const found = catalogParts.find(p => p.id===e.target.value);
                                  if (found) setPartForm({ part_name: found.part_name, part_number: found.part_number||"", quantity: "1", unit_cost: String(found.unit_cost||""), supplier: found.supplier||"", asset_part_id: found.id, model_part_id: found.model_part_id||null });
                                }} style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "9px", color: C.text, fontSize: 13 }}>
                                  <option value="">{t(lang,"selectFromCatalog")}</option>
                                  {catalogParts.map(p => <option key={p.id} value={p.id}>{p.part_name}{p.part_number?` (${p.part_number})`:""} — ${p.unit_cost||0}{p.stock_quantity!==undefined?` | Stock: ${p.stock_quantity}`:""}</option>)}
                                </select>
                              </div>
                            )}
                            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10 }}>
                              <Input label={t(lang,"partName")} value={partForm.part_name} onChange={pf("part_name")} />
                              <Input label={t(lang,"partNumber")} value={partForm.part_number} onChange={pf("part_number")} />
                              <Input label={t(lang,"quantity")} value={partForm.quantity} onChange={pf("quantity")} type="number" />
                              <Input label={t(lang,"unitCostLabel")} value={partForm.unit_cost} onChange={pf("unit_cost")} type="number" />
                              <Input label={t(lang,"supplier")} value={partForm.supplier} onChange={pf("supplier")} />
                            </div>
                            <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                              <Btn small onClick={() => submitPart(log.id)} disabled={saving}>{t(lang,"save")}</Btn>
                              <Btn small variant="secondary" onClick={() => setShowPartForm(null)}>{t(lang,"cancel")}</Btn>
                            </div>
                          </div>
                        )}
                        {parts[log.id]?.length > 0 ? (
                          <div style={{ overflowX: "auto" }}>
                            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                              <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
                                {[t(lang,"partName"),t(lang,"partNumber"),t(lang,"quantity"),"Unit","Total",t(lang,"supplier"),t(lang,"partApproval"),""].map(h => <th key={h} style={{ textAlign: "left", padding: "6px 10px", color: C.muted, fontWeight: 600, fontSize: 11, textTransform: "uppercase" }}>{h}</th>)}
                              </tr></thead>
                              <tbody>
                                {parts[log.id].map(part => ([
                                  <tr key={part.id} style={{ borderBottom: rejectingPart===part.id?"none":`1px solid ${C.border}22` }}>
                                    <td style={{ padding: "8px 10px", color: C.text, fontWeight: 600 }}>{part.part_name}</td>
                                    <td style={{ padding: "8px 10px", color: C.subtle, fontFamily: "monospace" }}>{part.part_number||"—"}</td>
                                    <td style={{ padding: "8px 10px", color: C.subtle }}>{part.quantity}</td>
                                    <td style={{ padding: "8px 10px", color: C.subtle }}>{part.unit_cost?`$${part.unit_cost}`:"—"}</td>
                                    <td style={{ padding: "8px 10px", color: C.accent, fontWeight: 700 }}>{part.total_cost?`$${part.total_cost}`:"—"}</td>
                                    <td style={{ padding: "8px 10px", color: C.subtle }}>{part.supplier||"—"}</td>
                                    <td style={{ padding: "8px 10px" }}>
                                      <Badge label={part.approval_status==="Approved"?`${t(lang,"approved")}${part.fulfillment_type?` · ${part.fulfillment_type==="Stock"?t(lang,"fulfilledFromStock"):t(lang,"toBeOrdered")}`:""}`:part.approval_status==="Rejected"?t(lang,"rejected"):t(lang,"pendingApproval")} color={part.approval_status==="Approved"?C.green:part.approval_status==="Rejected"?C.red:C.yellow} />
                                      {isEngineer && part.approval_status==="Pending" && (
                                        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6, minWidth: 150 }}>
                                          <input value={finalCostInputs[part.id] ?? part.unit_cost ?? ""} onChange={e => setFinalCostInputs(prev => ({ ...prev, [part.id]: e.target.value }))} type="number" placeholder={t(lang,"unitCostLabel")}
                                            style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "5px 8px", color: C.text, fontSize: 12 }} />
                                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                            {(part.asset_part_id || part.model_part_id) && (
                                              <Btn small onClick={() => approvePart(part, log.id, finalCostInputs[part.id] ?? part.unit_cost, "Stock")} disabled={saving} color={C.green}>✓ {t(lang,"useStock")}</Btn>
                                            )}
                                            <Btn small onClick={() => approvePart(part, log.id, finalCostInputs[part.id] ?? part.unit_cost, "Order")} disabled={saving} color={C.blue}>📦 {t(lang,"orderPart")}</Btn>
                                            <Btn small variant="danger" onClick={() => { setRejectingPart(part.id); setRejectReason(""); }}>✕ {t(lang,"reject")}</Btn>
                                          </div>
                                        </div>
                                      )}
                                    </td>
                                    <td style={{ padding: "8px 10px" }}><Btn small variant="danger" onClick={() => deletePart(part.id, log.id)}>{t(lang,"del")}</Btn></td>
                                  </tr>,
                                  rejectingPart===part.id ? (
                                    <tr key={part.id+"-reject"} style={{ borderBottom: `1px solid ${C.border}22` }}>
                                      <td colSpan={8} style={{ padding: "0 10px 10px" }}>
                                        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                                          <input value={rejectReason} onChange={e => setRejectReason(e.target.value)} placeholder={t(lang,"rejectionReasonPlaceholder")}
                                            style={{ flex: 1, background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "6px 10px", color: C.text, fontSize: 12 }} />
                                          <Btn small variant="danger" onClick={() => { rejectPart(part, log.id, rejectReason); setRejectingPart(null); }} disabled={saving}>{t(lang,"confirm")}</Btn>
                                          <Btn small variant="secondary" onClick={() => setRejectingPart(null)}>{t(lang,"cancel")}</Btn>
                                        </div>
                                      </td>
                                    </tr>
                                  ) : null
                                ]))}
                                <tr style={{ borderTop: `1px solid ${C.border}` }}>
                                  <td colSpan={4} style={{ padding: "8px 10px", color: C.muted, fontSize: 11 }}>Total</td>
                                  <td style={{ padding: "8px 10px", color: C.accent, fontWeight: 700 }}>${parts[log.id].reduce((s,p)=>s+(p.total_cost||0),0).toLocaleString()}</td>
                                  <td colSpan={3} />
                                </tr>
                              </tbody>
                            </table>
                          </div>
                        ) : <div style={{ fontSize: 12, color: C.muted }}>{t(lang,"noSpareParts")}</div>}
                      </div>

                      {/* Approval — a supervisor's own submission needs Engineer+ (never a fellow supervisor) */}
                      {log.approval_status==="Pending" && (log.performer_role === "supervisor" ? isEngineer : isSupervisor) && (
                        <ApprovalSection log={log} lang={lang} userRole={userRole} onApproved={(updated) => setLogs(prev => prev.map(l => l.id===updated.id?updated:l))} onRejected={(updated) => setLogs(prev => prev.map(l => l.id===updated.id?updated:l))} />
                      )}
                      {log.approval_status==="Pending" && log.performer_role === "supervisor" && !isEngineer && (
                        <div style={{ marginTop: 12, fontSize: 12, color: C.yellow }}>⏳ {t(lang,"awaitingEngineerApproval")}</div>
                      )}
                      {log.approval_status==="Approved" && log.approved_by && (
                        <div style={{ marginTop: 12, background: C.green+"11", border: `1px solid ${C.green}33`, borderRadius: 8, padding: "10px 14px", fontSize: 12, color: C.green }}>
                          ✅ {t(lang,"approvedBy")} <strong>{log.approved_by}</strong> · {log.approved_at ? fmtDateTime(log.approved_at) : ""}
                        </div>
                      )}
                      {log.approval_status==="Rejected" && log.rejection_notes && (
                        <div style={{ marginTop: 12, background: C.red+"11", border: `1px solid ${C.red}33`, borderRadius: 8, padding: "10px 14px", fontSize: 12, color: C.red }}>
                          ❌ {t(lang,"rejected")}: {log.rejection_notes}
                        </div>
                      )}
                      {isAdmin && <div style={{ marginTop: 12, display: "flex", justifyContent: "flex-end" }}><Btn small variant="danger" onClick={async () => { await supabase.from("spare_parts").delete().eq("log_id",log.id); await supabase.from("maintenance_logs").delete().eq("id",log.id); setLogs(prev=>prev.filter(l=>l.id!==log.id)); }}>{t(lang,"deleteLog")}</Btn></div>}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
     </div>
      {showChecklist && (
        <ChecklistModal asset={(assets||[]).find(a => a.name === wo.asset)} workOrderId={wo.id} lang={lang} userRole={userRole} onClose={() => { setShowChecklist(false); loadLogs(); }} />
      )}
    </div>
  );
}
const WO_CATEGORIES = ["MHE","HVAC","Fire Alarm & Suppression","Electrical","Plumbing","Civil & Structural","Security Systems","Lighting","General Maintenance"];
const WO_STATUSES = ["Open","In Progress","Awaiting PO","Awaiting Parts","Awaiting Approval","On Hold","Scheduled","Completed","Missed"];
const CATEGORY_ICONS = { "MHE":"🏭","HVAC":"❄️","Fire Alarm & Suppression":"🔥","Electrical":"⚡","Plumbing":"🔧","Civil & Structural":"🏗️","Security Systems":"🔒","Lighting":"💡","General Maintenance":"🔨" };

function WorkOrders({ workOrders, setWorkOrders, loading, onAdd, isAdmin, isSupervisor, isMaintenance, isEngineer, technicians, vendors, assets, lang, userRole, sites }) {
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [editItem, setEditItem] = useState(null);
  const [deleteItem, setDeleteItem] = useState(null);
  const [selectedWO, setSelectedWO] = useState(null);
  const [noteItem, setNoteItem] = useState(null);
  const [noteText, setNoteText] = useState("");
  const [logWO, setLogWO] = useState(null);
  const [siteFilter, setSiteFilter] = useState("All");
  const [catFilter, setCatFilter] = useState("All");
  const [statusFilter, setStatusFilter] = useState("Active");
  const [showArchived, setShowArchived] = useState(false);
  const [woType, setWoType] = useState("pm");
  const [archiveMonth, setArchiveMonth] = useState("All");
  const [search, setSearch] = useState("");
  const [form, setForm] = useState({ title: "", asset: "", category: "MHE", priority: "Medium", start_date: "", due: "", vendor: "", site: "", action_plan: "", target_date: "", assignee: "" });
  const [manualAsset, setManualAsset] = useState(false);
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));
  const vendorOptions = ["— None —",...vendors.filter(v => v.status==="Active").map(v => v.name)];
  const technicianOptions = ["— Unassigned —",...(technicians||[]).map(tc => tc.name)];

  // Auto-set (and lock) site + category when a registered asset is selected
  const handleAssetSelect = (assetName) => {
    const found = assets.find(a => a.name === assetName);
    setForm(p => ({ ...p, asset: assetName, site: found?.location || p.site, category: found?.category || p.category }));
  };

  const toggleManualAsset = () => {
    setManualAsset(v => !v);
    setForm(p => ({ ...p, asset: "", site: "" }));
  };

  // A plain maintenance user only sees work orders assigned to them; everyone else sees all.
  const visibleWorkOrders = userRole?.role === "maintenance" ? workOrders.filter(w => w.assignee === userRole.name) : workOrders;

  // Split active vs archived
  const typeFiltered = visibleWorkOrders.filter(w => woType === "pm" ? w.title.startsWith("PM -") : !w.title.startsWith("PM -"));
  const activeWOs = typeFiltered.filter(w => w.status !== "Completed");
  const archivedWOs = typeFiltered.filter(w => w.status === "Completed");

  const applyFilters = (list) => list.filter(w =>
    (siteFilter === "All" || w.site === siteFilter) &&
    (catFilter === "All" || w.category === catFilter) &&
    (statusFilter === "All" || statusFilter === "Active" || w.status === statusFilter)
  );

  const filteredActive = applyFilters(activeWOs);
  const filteredArchived = applyFilters(archivedWOs).filter(w => {
    if (archiveMonth === "All") return true;
    const d = new Date(w.updated_at || w.start_date || "");
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}` === archiveMonth;
  });

  // Get unique months from archived WOs for filter
  const archiveMonths = ["All", ...new Set(archivedWOs.map(w => {
    const d = new Date(w.updated_at || w.start_date || "");
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
  }).filter(Boolean)).values()].sort().reverse();

  // Free-text search — spans PM + Other, active + archived, ignores the type toggle
  const isSearching = search.trim().length > 0;
  const searchResults = (() => {
    if (!isSearching) return [];
    const q = search.trim().toLowerCase();
    return visibleWorkOrders
      .filter(w => [w.id, w.title, w.asset, w.vendor, w.status_note, w.category, w.site, w.assignee]
        .filter(Boolean).some(v => String(v).toLowerCase().includes(q)))
      .filter(w => (siteFilter === "All" || w.site === siteFilter) && (catFilter === "All" || w.category === catFilter))
      .sort((a,b) => (b.updated_at||b.start_date||"").localeCompare(a.updated_at||a.start_date||""));
  })();

  // Group by site
  const groupBySite = (list) => {
    const groups = {};
    list.forEach(wo => {
      const site = wo.site || "Unassigned";
      if (!groups[site]) groups[site] = [];
      groups[site].push(wo);
    });
    return groups;
  };

  const activeGroups = siteFilter === "All" ? groupBySite(filteredActive) : { [siteFilter]: filteredActive };
  const archivedGroups = siteFilter === "All" ? groupBySite(filteredArchived) : { [siteFilter]: filteredArchived };

  // Per-site KPIs
  const siteKPIs = sites.filter(s => s !== "— Select Site —").map(site => ({
    site,
    open: visibleWorkOrders.filter(w => w.site === site && w.status === "Open").length,
    inProgress: visibleWorkOrders.filter(w => w.site === site && w.status === "In Progress").length,
    overdue: visibleWorkOrders.filter(w => w.site === site && w.due && w.due <= TODAY && w.status !== "Completed").length,
    total: visibleWorkOrders.filter(w => w.site === site && w.status !== "Completed").length,
  })).filter(s => s.total > 0);

  const submit = async () => {
    if (!form.title || !form.asset) { setError(t(lang,"title")); return; }
    if (manualAsset && !form.site) { setError(t(lang,"site")); return; }
    setSaving(true); setError(null);
    const vendorName = form.vendor === "— None —" || !form.vendor ? null : form.vendor;
    const assigneeName = form.assignee === "— Unassigned —" || !form.assignee ? null : form.assignee;
    const found = assets.find(a => a.name === form.asset);
    const record = { id: uid("WO"), title: form.title, asset: form.asset, asset_id: found?.id || null, category: found?.category || form.category, priority: form.priority, status: "Open", assignee: assigneeName, start_date: form.start_date||null, due: form.due||null, vendor: vendorName, site: found?.location || form.site || null, action_plan: form.action_plan||null, target_date: form.target_date||null };
    const { error: err } = await supabase.from("work_orders").insert([record]);
    if (err) { setError(err.message); } else {
      onAdd(record);
      logAudit({ entityType: "work_order", entityId: record.id, entityLabel: record.title, action: "created", performedBy: userRole?.name, performedByRole: userRole?.role, details: `${record.category||"—"} · ${record.priority}`, site: record.site });
      if (vendorName) {
        const { data: vd } = await supabase.from("vendors").select("id, open_orders").eq("name", vendorName).single();
        if (vd) await supabase.from("vendors").update({ open_orders: (vd.open_orders||0)+1 }).eq("id", vd.id);
      }
      if (assigneeName) await notifyAssignee(assigneeName, `${t(lang,"assignedToWO")}: ${record.title} (${record.id})`, record.id);
      setForm({ title: "", asset: "", category: "MHE", priority: "Medium", start_date: "", due: "", vendor: "", site: "", action_plan: "", target_date: "", assignee: "" });
      setManualAsset(false);
      setShowForm(false);
    }
    setSaving(false);
  };

  const updateStatus = async (id, val) => {
    const wo = workOrders.find(w => w.id === id);
    await supabase.from("work_orders").update({ status: val }).eq("id", id);
    setWorkOrders(prev => prev.map(w => w.id === id ? { ...w, status: val } : w));
    if (wo && wo.status !== val) logAudit({ entityType: "work_order", entityId: id, entityLabel: wo.title, action: "status_changed", performedBy: userRole?.name, performedByRole: userRole?.role, details: `Status: ${wo.status} → ${val}`, site: wo.site });
    if (wo?.vendor && val === "Completed" && wo.status !== "Completed") {
      const { data: vd } = await supabase.from("vendors").select("id, open_orders").eq("name", wo.vendor).single();
      if (vd) await supabase.from("vendors").update({ open_orders: Math.max(0,(vd.open_orders||0)-1) }).eq("id", vd.id);
    }
    if (wo?.vendor && wo.status === "Completed" && val !== "Completed") {
      const { data: vd } = await supabase.from("vendors").select("id, open_orders").eq("name", wo.vendor).single();
      if (vd) await supabase.from("vendors").update({ open_orders: (vd.open_orders||0)+1 }).eq("id", vd.id);
    }
    if (val === "Completed" && wo?.status !== "Completed" && wo?.asset) {
      const { data: assetData } = await supabase.from("assets").select("id").eq("name", wo.asset).single();
      if (assetData) {
        await supabase.from("maintenance_logs").insert([{ id: uid("LOG"), asset_id: assetData.id, asset_name: wo.asset, log_type: wo.title.startsWith("PM -") ? "Preventive Maintenance" : "Corrective Repair", title: wo.title, description: `Work order completed on ${TODAY}.\nCategory: ${wo.category||"—"}\nVendor: ${wo.vendor||"—"}\nPriority: ${wo.priority}`, performed_by: wo.assignee||"—", vendor: wo.vendor||null, start_date: wo.start_date||TODAY, end_date: TODAY, cost: null, status: "Completed", downtime_start: null, downtime_end: null, downtime_hours: null }]);
        // Update last_pm_date to actual completion date for PM work orders
        if (wo.title.startsWith("PM -")) {
          await supabase.from("assets").update({ last_pm_date: TODAY }).eq("id", assetData.id);
        }
      }
    }
  };

  const updatePriority = async (id, val) => { await supabase.from("work_orders").update({ priority: val }).eq("id",id); setWorkOrders(prev => prev.map(wo => wo.id===id?{...wo,priority:val}:wo)); };
  const saveEdit = async (updated) => { const { error: err } = await supabase.from("work_orders").update(updated).eq("id",updated.id); if (!err) { setWorkOrders(prev => prev.map(wo => wo.id===updated.id?updated:wo)); setEditItem(null); } else setError(err.message); };
  const saveNote = async () => {
    if (!noteItem) return;
    await supabase.from("work_orders").update({ status_note: noteText }).eq("id", noteItem.id);
    setWorkOrders(prev => prev.map(w => w.id === noteItem.id ? { ...w, status_note: noteText } : w));
    setNoteItem(null);
    setNoteText("");
  };
  const confirmDelete = async () => { await supabase.from("work_orders").delete().eq("id",deleteItem.id); setWorkOrders(prev => prev.filter(wo => wo.id!==deleteItem.id)); setDeleteItem(null); };

  const WOTable = ({ wos }) => (
    <div style={{ overflowX: "auto" }}>
      <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 700 }}>
        <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
          {[t(lang,"id"),t(lang,"title"),t(lang,"asset"),t(lang,"category"),t(lang,"priority"),t(lang,"status"),t(lang,"lastUpdate"),t(lang,"vendor"),t(lang,"due"),t(lang,"photos"),...(isAdmin?[t(lang,"actions")]:[])].map(h => <th key={h} style={{ textAlign: "left", padding: "8px 12px", fontSize: 11, color: C.muted, textTransform: "uppercase", fontWeight: 600 }}>{h}</th>)}
        </tr></thead>
        <tbody>
          {wos.map((wo,i) => (
            <tr key={wo.id} style={{ borderBottom: `1px solid ${C.border}22`, background: i%2===0?"transparent":C.surface+"44" }}>
              <td style={{ padding: "10px 12px", fontSize: 11, color: C.muted, fontFamily: "monospace" }}>{wo.id}</td>
              <td style={{ padding: "10px 12px", fontSize: 13, color: C.text, fontWeight: 600, maxWidth: 220 }}>
                {wo.title}
                {wo.action_plan && <div style={{ fontSize: 11, color: C.muted, fontWeight: 400, marginTop: 3 }} title={wo.action_plan}>📋 {wo.action_plan.length > 60 ? wo.action_plan.slice(0,60)+"…" : wo.action_plan}</div>}
                {wo.assignee && <div style={{ fontSize: 11, color: C.muted, fontWeight: 400, marginTop: 3 }}>👷 {wo.assignee}</div>}
              </td>
              <td style={{ padding: "10px 12px", fontSize: 12, color: C.subtle }}>{wo.asset}</td>
              <td style={{ padding: "10px 12px", fontSize: 12, color: C.subtle }}>{CATEGORY_ICONS[wo.category]||"🔧"} {wo.category||"—"}</td>
              <td style={{ padding: "10px 12px" }}><StatusSel value={wo.priority} options={["Critical","High","Medium","Low"]} onChange={val => updatePriority(wo.id,val)} /></td>
              <td style={{ padding: "10px 12px" }}><StatusSel value={wo.status} options={isAdmin || isSupervisor ? WO_STATUSES : WO_STATUSES.filter(s => s !== "Completed")} onChange={val => updateStatus(wo.id,val)} /></td>
                <td style={{ padding: "10px 12px", maxWidth: 200 }}>
                {wo.status_note ? (
                  <div style={{ fontSize: 11, color: C.subtle, background: C.surface, borderRadius: 4, padding: "4px 8px" }}>{wo.status_note}</div>
                ) : (
                  isAdmin && <button onClick={() => { setNoteItem(wo); setNoteText(wo.status_note||""); }} style={{ fontSize: 11, color: C.muted, background: "transparent", border: `1px dashed ${C.border}`, borderRadius: 4, padding: "3px 8px", cursor: "pointer" }}>+ {t(lang,"addUpdate")}</button>
                )}
                {wo.status_note && isAdmin && (
                  <button onClick={() => { setNoteItem(wo); setNoteText(wo.status_note||""); }} style={{ fontSize: 10, color: C.muted, background: "transparent", border: "none", cursor: "pointer", display: "block", marginTop: 2 }}>✏️ {t(lang,"edit")}</button>
                )}
              </td>
              <td style={{ padding: "10px 12px", fontSize: 12, color: C.subtle }}>{wo.vendor||"—"}</td>
              <td style={{ padding: "10px 12px", fontSize: 12, color: wo.due&&wo.due<=TODAY&&wo.status!=="Completed"?C.red:C.subtle }}>
                {wo.due||"—"}
                {wo.target_date && <div style={{ fontSize: 10, color: C.muted, marginTop: 2 }}>🎯 {fmtDate(wo.target_date)}</div>}
              </td>
              <td style={{ padding: "10px 12px" }}>
                <div style={{ display: "flex", gap: 6 }}>
                  <Btn small onClick={() => setSelectedWO(wo)} color={C.purple}>📷</Btn>
                  {isMaintenance && <Btn small onClick={() => setLogWO(wo)} color={C.green}>🔧</Btn>}
                  {isAdmin && <><Btn small onClick={() => setEditItem(wo)} color={C.blue}>{t(lang,"edit")}</Btn><Btn small variant="danger" onClick={() => setDeleteItem(wo)}>{t(lang,"del")}</Btn></>}
                </div>
              </td>
            </tr>
          ))}
          {wos.length===0 && <tr><td colSpan={isAdmin?10:9} style={{ padding: 32, textAlign: "center", color: C.muted, fontSize: 13 }}>{t(lang,"noWorkOrdersForSite")}</td></tr>}
        </tbody>
      </table>
    </div>
  );

  return (
    <div>
      {selectedWO && <WorkOrderPhotosModal workOrder={selectedWO} lang={lang} onClose={() => setSelectedWO(null)} />}
      {logWO && <WOMaintenanceModal wo={logWO} onClose={() => setLogWO(null)} isAdmin={isAdmin} isSupervisor={isSupervisor} isMaintenance={isMaintenance} isEngineer={isEngineer} technicians={technicians} userRole={userRole} lang={lang} vendors={vendors} assets={assets} />}
      {noteItem && (
        <div style={{ position: "fixed", inset: 0, background: "#000000aa", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }}>
          <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, padding: 24, width: "100%", maxWidth: 460 }}>
            <div style={{ fontSize: 15, fontWeight: 700, color: C.accent, marginBottom: 4 }}>{t(lang,"statusUpdate")}</div>
            <div style={{ fontSize: 12, color: C.muted, marginBottom: 16 }}>{noteItem.title}</div>
            <textarea value={noteText} onChange={e => setNoteText(e.target.value)}
              placeholder="e.g. Awaiting PO approval from procurement team..."
              rows={3} style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px", color: C.text, fontSize: 14, boxSizing: "border-box", resize: "vertical", marginBottom: 16 }} />
            <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
              {["Awaiting PO","Awaiting Parts","Awaiting Approval","On Hold","Scheduled"].map(s => (
                <button key={s} onClick={() => setNoteText(s)} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "5px 10px", fontSize: 11, color: C.subtle, cursor: "pointer" }}>{s}</button>
              ))}
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <Btn onClick={saveNote}>{t(lang,"save")}</Btn>
              <Btn variant="secondary" onClick={() => { setNoteItem(null); setNoteText(""); }}>{t(lang,"cancel")}</Btn>
            </div>
          </div>
        </div>
      )}
      {editItem && <EditModal lang={lang} title={t(lang,"workOrders")} data={editItem} fields={[{key:"title",label:t(lang,"title")},{key:"asset",label:t(lang,"asset")},{key:"category",label:t(lang,"category"),options:WO_CATEGORIES},{key:"site",label:t(lang,"site"),options:sites},{key:"priority",label:t(lang,"priority"),options:["Critical","High","Medium","Low"]},{key:"status",label:t(lang,"status"),options:WO_STATUSES},{key:"status_note",label:t(lang,"statusUpdate")},{key:"vendor",label:t(lang,"vendor"),options:vendorOptions},{key:"assignee",label:t(lang,"assignee"),options:technicianOptions},{key:"start_date",label:t(lang,"startDate"),type:"date"},{key:"due",label:t(lang,"dueDate"),type:"date"},{key:"target_date",label:t(lang,"targetCompletion"),type:"date"},{key:"action_plan",label:t(lang,"actionPlan")}]} onSave={saveEdit} onClose={() => setEditItem(null)} />}
      {deleteItem && <ConfirmDel lang={lang} name={deleteItem.title} onConfirm={confirmDelete} onClose={() => setDeleteItem(null)} />}
      <ErrBanner msg={error} onDismiss={() => setError(null)} />

      {/* Per-Site KPIs */}
      {siteKPIs.length > 0 && (
        <div style={{ marginBottom: 24 }}>
          <div style={{ fontSize: 13, color: C.muted, textTransform: "uppercase", fontWeight: 600, marginBottom: 12 }}>{t(lang,"siteKPIs")}</div>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            {siteKPIs.map(s => (
              <div key={s.site} onClick={() => setSiteFilter(s.site)} style={{ background: siteFilter===s.site?C.accent+"22":C.card, border: `1px solid ${siteFilter===s.site?C.accent:C.border}`, borderRadius: 10, padding: "12px 16px", cursor: "pointer", minWidth: 130 }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: siteFilter===s.site?C.accent:C.text, marginBottom: 6 }}>{s.site}</div>
                <div style={{ display: "flex", gap: 10, fontSize: 12 }}>
                  <span style={{ color: C.accent }}>{s.open} {t(lang,"open")}</span>
                  {s.overdue > 0 && <span style={{ color: C.red }}>⚠️ {s.overdue}</span>}
                  {s.inProgress > 0 && <span style={{ color: C.blue }}>{s.inProgress} WIP</span>}
                </div>
              </div>
            ))}
            {siteFilter !== "All" && (
              <div onClick={() => setSiteFilter("All")} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: "12px 16px", cursor: "pointer", display: "flex", alignItems: "center" }}>
                <span style={{ fontSize: 12, color: C.muted }}>✕ {t(lang,"all")}</span>
              </div>
            )}
          </div>
        </div>
      )}
{/* Search */}
      <div style={{ marginBottom: 14, display: "flex", gap: 8, alignItems: "center" }}>
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder={t(lang,"searchWorkOrders")}
          style={{ flex: 1, minWidth: 240, maxWidth: 460, background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "9px 12px", color: C.text, fontSize: 13, boxSizing: "border-box" }} />
        {isSearching && (
          <button onClick={() => setSearch("")} style={{ background: "none", border: "none", color: C.muted, cursor: "pointer", fontSize: 12 }}>{t(lang,"clearSearch")}</button>
        )}
      </div>
      {/* PM vs Other Toggle */}
      {!isSearching && (
        <div style={{ display: "flex", gap: 8, marginBottom: 18 }}>
          <button onClick={() => setWoType("pm")} style={{ background: woType==="pm"?C.blue:C.card, color: woType==="pm"?"#fff":C.muted, border: `1px solid ${woType==="pm"?C.blue:C.border}`, borderRadius: 6, padding: "8px 16px", fontSize: 13, cursor: "pointer", fontWeight: 700 }}>📅 Scheduled PM</button>
          <button onClick={() => setWoType("other")} style={{ background: woType==="other"?C.accent:C.card, color: woType==="other"?"#fff":C.muted, border: `1px solid ${woType==="other"?C.accent:C.border}`, borderRadius: 6, padding: "8px 16px", fontSize: 13, cursor: "pointer", fontWeight: 700 }}>🔧 Other Work Orders</button>
        </div>
      )}
      {/* Filters */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 18, flexWrap: "wrap", gap: 10 }}>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <select value={siteFilter} onChange={e => setSiteFilter(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", color: C.text, fontSize: 12 }}>
            <option value="All">{t(lang,"all")} Sites</option>
            {sites.filter(s => s !== "— Select Site —").map(s => <option key={s}>{s}</option>)}
          </select>
          <select value={catFilter} onChange={e => setCatFilter(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", color: C.text, fontSize: 12 }}>
            <option value="All">{t(lang,"all")} {t(lang,"category")}</option>
            {WO_CATEGORIES.map(c => <option key={c}>{c}</option>)}
          </select>
          {!isSearching && (
            <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", color: C.text, fontSize: 12 }}>
              <option value="Active">Active</option>
              <option value="All">{t(lang,"all")}</option>
              {WO_STATUSES.filter(s => s !== "Completed").map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          )}
        </div>
        <Btn onClick={() => setShowForm(v => !v)}>{t(lang,"newWorkOrder")}</Btn>
      </div>

      {/* New WO Form */}
      {showForm && (
        <div style={{ background: C.card, border: `1px solid ${C.accent}44`, borderRadius: 10, padding: 20, marginBottom: 18 }}>
          <div style={{ color: C.accent, fontWeight: 700, marginBottom: 14, fontSize: 13, textTransform: "uppercase" }}>{t(lang,"newWorkOrder")}</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
            <Input label={t(lang,"title")} value={form.title} onChange={f("title")} />
            <div>
              <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t(lang,"asset")}</div>
              {manualAsset ? (
                <input value={form.asset} onChange={e => f("asset")(e.target.value)} placeholder={t(lang,"manualAssetPlaceholder")}
                  style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px", color: C.text, fontSize: 14, boxSizing: "border-box" }} />
              ) : (
                <select value={form.asset} onChange={e => handleAssetSelect(e.target.value)} style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px", color: C.text, fontSize: 14 }}>
                  <option value="">{t(lang,"selectAsset")}</option>
                  {(assets||[]).map(a => <option key={a.id} value={a.name}>{a.name} ({a.location})</option>)}
                </select>
              )}
              <button onClick={toggleManualAsset} style={{ background: "none", border: "none", color: C.accent, cursor: "pointer", fontSize: 11, marginTop: 4, padding: 0 }}>
                {manualAsset ? t(lang,"chooseFromAssetList") : t(lang,"assetNotInList")}
              </button>
            </div>
            {manualAsset ? (
              <Sel label={t(lang,"category")} value={form.category} onChange={f("category")} options={WO_CATEGORIES} />
            ) : (
              <div>
                <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t(lang,"categoryFromAsset")}</div>
                <div style={{ background: C.surface+"88", border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px", color: form.category?C.text:C.muted, fontSize: 14 }}>{form.category || "—"}</div>
              </div>
            )}
            {manualAsset ? (
              <Sel label={t(lang,"site")} value={form.site||"— Select Site —"} onChange={f("site")} options={sites} />
            ) : (
              <div>
                <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t(lang,"siteFromAsset")}</div>
                <div style={{ background: C.surface+"88", border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px", color: form.site?C.text:C.muted, fontSize: 14 }}>{form.site || "—"}</div>
              </div>
            )}
            <Input label={t(lang,"startDate")} value={form.start_date} onChange={f("start_date")} type="date" />
            <Input label={t(lang,"dueDate")} value={form.due} onChange={f("due")} type="date" />
            <Sel label={t(lang,"priority")} value={form.priority} onChange={f("priority")} options={["Critical","High","Medium","Low"]} />
            <Sel label={t(lang,"vendor")} value={form.vendor} onChange={f("vendor")} options={vendorOptions} />
            {isSupervisor && <Sel label={t(lang,"assignee")} value={form.assignee||"— Unassigned —"} onChange={f("assignee")} options={technicianOptions} />}
            <Input label={t(lang,"targetCompletion")} value={form.target_date} onChange={f("target_date")} type="date" />
          </div>
          <div style={{ marginTop: 12 }}>
            <Textarea label={t(lang,"actionPlan")} value={form.action_plan} onChange={f("action_plan")} placeholder={t(lang,"actionPlanPlaceholder")} />
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
            <Btn onClick={submit} disabled={saving}>{saving?t(lang,"saving"):t(lang,"create")}</Btn>
            <Btn variant="secondary" onClick={() => { setShowForm(false); setManualAsset(false); }}>{t(lang,"cancel")}</Btn>
          </div>
        </div>
      )}

      {/* Search results — flat list across PM/Other and active/archived */}
      {!loading && isSearching && (
        <div>
          <div style={{ fontSize: 13, color: C.muted, marginBottom: 12 }}>{t(lang,"searchResultsFor")} "{search.trim()}" — {searchResults.length} {t(lang,"workOrders")}</div>
          <WOTable wos={searchResults} />
        </div>
      )}

      {/* Active Work Orders grouped by site */}
      {loading ? <Spinner lang={lang} /> : isSearching ? null : (
        <div>
          {Object.entries(activeGroups).map(([site, wos]) => wos.length === 0 ? null : (
            <div key={site} style={{ marginBottom: 28 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
                <div style={{ fontSize: 14, fontWeight: 700, color: C.text }}>📍 {site}</div>
                <div style={{ fontSize: 12, color: C.muted }}>{wos.length} {t(lang,"workOrders")}</div>
                {wos.filter(w => w.due && w.due <= TODAY).length > 0 && (
                  <Badge label={`⚠️ ${wos.filter(w => w.due && w.due <= TODAY).length} overdue`} color={C.red} />
                )}
              </div>
              <WOTable wos={wos} />
            </div>
          ))}
          {Object.values(activeGroups).every(g => g.length === 0) && (
            <div style={{ textAlign: "center", padding: 40, color: C.muted, fontSize: 13 }}>{t(lang,"noWorkOrdersFound")}</div>
          )}

          {/* Archived Section */}
          <div style={{ marginTop: 24, borderTop: `1px solid ${C.border}`, paddingTop: 20 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <div style={{ fontSize: 14, fontWeight: 700, color: C.muted }}>📦 {t(lang,"archived")}</div>
                <Badge label={`${archivedWOs.length}`} color={C.muted} />
              </div>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                {showArchived && (
                  <select value={archiveMonth} onChange={e => setArchiveMonth(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "5px 10px", color: C.text, fontSize: 12 }}>
                    {archiveMonths.map(m => <option key={m} value={m}>{m === "All" ? t(lang,"all") : m}</option>)}
                  </select>
                )}
                <button onClick={() => setShowArchived(v => !v)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "6px 12px", color: C.muted, cursor: "pointer", fontSize: 12 }}>
                  {showArchived ? t(lang,"hideArchived") : t(lang,"showArchived")}
                </button>
              </div>
            </div>
            {showArchived && (
              <div>
                {Object.entries(archivedGroups).map(([site, wos]) => wos.length === 0 ? null : (
                  <div key={site} style={{ marginBottom: 20 }}>
                    <div style={{ fontSize: 13, fontWeight: 700, color: C.muted, marginBottom: 10 }}>📍 {site}</div>
                    <WOTable wos={wos} />
                  </div>
                ))}
                {Object.values(archivedGroups).every(g => g.length === 0) && (
                  <div style={{ textAlign: "center", padding: 20, color: C.muted, fontSize: 13 }}>{t(lang,"noWorkOrdersFound")}</div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
const TICKET_STATUSES = ["Open","In Progress","Resolved","Closed"];
const ARCHIVED_TICKET_STATUSES = ["Resolved","Closed"];

function TicketDetail({ ticket, allTickets, onClose, onUpdated, onChildAdded, onSelectTicket, isMaintenance, isSupervisor, isEngineer, isAdmin, technicians, vendors, departmentOptions, workOrders, setWorkOrders, lang, userRole }) {
  const [events, setEvents] = useState([]);
  const [loadingEvents, setLoadingEvents] = useState(true);
  const [comment, setComment] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [assigning, setAssigning] = useState(false);
  const [assignTech, setAssignTech] = useState(ticket.assignee || "— Unassigned —");
  const [assignVendor, setAssignVendor] = useState(ticket.vendor || "— None —");
  const [assignDepts, setAssignDepts] = useState(ticket.departments || []);
  const [customDept, setCustomDept] = useState("");
  const [editingTarget, setEditingTarget] = useState(false);
  const [targetDateVal, setTargetDateVal] = useState(ticket.target_date || "");
  const [photos, setPhotos] = useState([]);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [showSubForm, setShowSubForm] = useState(false);
  const [subForm, setSubForm] = useState({ title: "", category: ticket.category||"General Maintenance", priority: "Medium", assignee: "", vendor: "", departments: [], target_date: "" });
  const subF = (k) => (v) => setSubForm(p => ({ ...p, [k]: v }));
  const toggleSubDept = (d) => setSubForm(p => ({ ...p, departments: p.departments.includes(d) ? p.departments.filter(x => x!==d) : [...p.departments, d] }));

  const childTickets = (allTickets||[]).filter(tk => tk.parent_ticket_id === ticket.id);
  const parentTicket = ticket.parent_ticket_id ? (allTickets||[]).find(tk => tk.id === ticket.parent_ticket_id) : null;
  const allChildrenClosed = childTickets.length>0 && childTickets.every(c => ARCHIVED_TICKET_STATUSES.includes(c.status));
  const isRequester = userRole?.name && userRole.name === ticket.requested_by;

  useEffect(() => { loadEvents(); loadPhotos(); }, []);
  const loadEvents = async () => {
    setLoadingEvents(true);
    const { data } = await supabase.from("ticket_events").select("*").eq("ticket_id", ticket.id).order("at", { ascending: true });
    setEvents(data || []);
    setLoadingEvents(false);
  };
  const loadPhotos = async () => {
    const { data } = await supabase.from("ticket_photos").select("*").eq("ticket_id", ticket.id).order("uploaded_at", { ascending: false });
    setPhotos(data || []);
  };

  const uploadPhotos = async (files) => {
    setUploadingPhoto(true); setError(null);
    for (const file of files) {
      const path = `ticket-photos/${ticket.id}/${Date.now()}-${file.name}`;
      const { error: upErr } = await supabase.storage.from("asset-documents").upload(path, file);
      if (upErr) { setError(upErr.message); continue; }
      const record = { id: uid("TPH"), ticket_id: ticket.id, file_name: file.name, file_path: path, uploaded_by: userRole?.name || "—" };
      const { error: err } = await supabase.from("ticket_photos").insert([record]);
      if (!err) setPhotos(prev => [record, ...prev]);
    }
    await logEvent("photo", t(lang,"photoAdded"));
    setUploadingPhoto(false);
  };

  const photoUrl = (p) => supabase.storage.from("asset-documents").getPublicUrl(p.file_path).data.publicUrl;

  const logEvent = async (event_type, note) => {
    const entry = { id: uid("TEV"), ticket_id: ticket.id, event_type, note, by: userRole?.name || "—", department: userRole?.department || null };
    await supabase.from("ticket_events").insert([entry]);
    setEvents(prev => [...prev, entry]);
  };

  const addComment = async () => {
    if (!comment.trim()) return;
    setSaving(true); setError(null);
    await logEvent("comment", comment.trim());
    setComment("");
    setSaving(false);
  };

  const changeStatus = async (newStatus) => {
    if (newStatus === ticket.status) return;
    setSaving(true); setError(null);
    const { error: err } = await supabase.from("tickets").update({ status: newStatus }).eq("id", ticket.id);
    if (err) { setError(err.message); setSaving(false); return; }
    await logEvent("status_change", `${ticket.status} → ${newStatus}`);
    if (ARCHIVED_TICKET_STATUSES.includes(newStatus)) logAudit({ entityType: "ticket", entityId: ticket.id, entityLabel: ticket.title, action: "closed", performedBy: userRole?.name, performedByRole: userRole?.role, details: `${ticket.status} → ${newStatus}`, site: ticket.site });
    onUpdated({ ...ticket, status: newStatus });
    setSaving(false);
  };

  const exportTicketPDF = () => {
    exportDetailPDF({
      title: "TICKET REPORT",
      subtitle: `${ticket.title} — ${ticket.id}`,
      fields: [
        [t(lang,"title"), ticket.title], [t(lang,"category"), ticket.category],
        [t(lang,"priority"), ticket.priority], [t(lang,"status"), ticket.status],
        [t(lang,"site"), ticket.site], [t(lang,"specificLocation"), ticket.location_detail],
        [t(lang,"linkedAssetOptional"), ticket.asset_name],
        [t(lang,"requestedBy"), ticket.requested_by],
        [t(lang,"assignee"), ticket.assignee], [t(lang,"vendor"), ticket.vendor],
        [t(lang,"departments"), (ticket.departments||[]).join(", ")||null],
        [t(lang,"targetCompletion"), ticket.target_date?fmtDate(ticket.target_date):null],
        [t(lang,"linkedWorkOrder"), ticket.work_order_id],
        [t(lang,"descriptionNotes"), ticket.description],
      ],
      tableTitle: t(lang,"ticketLog"),
      tableHead: [t(lang,"date"), t(lang,"performedBy"), t(lang,"descriptionNotes")],
      tableRows: events.map(ev => [fmtDateTime(ev.at), `${ev.by}${ev.department?` (${ev.department})`:""}`, ev.note||ev.event_type]),
      filename: `Ticket_${ticket.id}_${TODAY}.pdf`,
    });
  };

  const saveAssignment = async () => {
    setSaving(true); setError(null);
    const assignee = assignTech === "— Unassigned —" ? null : assignTech;
    const vendor = assignVendor === "— None —" ? null : assignVendor;
    const departments = assignDepts.length ? assignDepts : null;
    const { error: err } = await supabase.from("tickets").update({ assignee, vendor, departments }).eq("id", ticket.id);
    if (err) { setError(err.message); setSaving(false); return; }
    const parts = [];
    if (assignee) parts.push(`${t(lang,"assignee")}: ${assignee}`);
    if (vendor) parts.push(`${t(lang,"vendor")}: ${vendor}`);
    if (departments) parts.push(`${t(lang,"departments")}: ${departments.join(", ")}`);
    await logEvent("assignment", parts.length ? parts.join(" · ") : t(lang,"unassigned"));
    if (assignee && assignee !== ticket.assignee) await notifyAssignee(assignee, `${t(lang,"assignedToTicket")}: ${ticket.title} (${ticket.id})`, ticket.id);
    onUpdated({ ...ticket, assignee, vendor, departments });
    setAssigning(false);
    setSaving(false);
  };

  const toggleDept = (d) => setAssignDepts(prev => prev.includes(d) ? prev.filter(x => x !== d) : [...prev, d]);
  const addCustomDept = () => {
    const d = customDept.trim();
    if (!d || assignDepts.includes(d)) return;
    setAssignDepts(prev => [...prev, d]);
    setCustomDept("");
  };

  const saveTargetDate = async () => {
    setSaving(true); setError(null);
    const { error: err } = await supabase.from("tickets").update({ target_date: targetDateVal || null }).eq("id", ticket.id);
    if (err) { setError(err.message); setSaving(false); return; }
    await logEvent("target_date_change", targetDateVal ? `${t(lang,"targetCompletion")}: ${fmtDate(targetDateVal)}` : t(lang,"targetCompletion"));
    onUpdated({ ...ticket, target_date: targetDateVal || null });
    setEditingTarget(false);
    setSaving(false);
  };

  const convertToWorkOrder = async () => {
    setSaving(true); setError(null);
    const woId = uid("WO");
    const newWO = { id: woId, title: `${t(lang,"tickets")} — ${ticket.title}`, asset: ticket.asset_name || ticket.title, asset_id: ticket.asset_id || null, category: ticket.category || null, priority: ticket.priority || "Medium", status: "Open", assignee: ticket.assignee || null, start_date: TODAY, due: null, vendor: ticket.vendor || null, site: ticket.site || null };
    const { error: err } = await supabase.from("work_orders").insert([newWO]);
    if (err) { setError(err.message); setSaving(false); return; }
    const { error: linkErr } = await supabase.from("tickets").update({ work_order_id: woId, status: "In Progress" }).eq("id", ticket.id);
    if (linkErr) { setError(linkErr.message); setSaving(false); return; }
    if (setWorkOrders) setWorkOrders(prev => [newWO, ...prev]);
    await logEvent("status_change", `${t(lang,"linkedWorkOrder")}: ${woId}`);
    if (ticket.assignee) await notifyAssignee(ticket.assignee, `${t(lang,"assignedToWO")}: ${newWO.title} (${woId})`, woId);
    onUpdated({ ...ticket, work_order_id: woId, status: "In Progress" });
    setSaving(false);
  };

  const technicianOptions = ["— Unassigned —", ...(technicians||[]).map(tc => tc.name)];
  const vendorOptions = ["— None —", ...(vendors||[]).filter(v => v.status==="Active").map(v => v.name)];

  const submitSubTicket = async () => {
    if (!subForm.title) { setError(t(lang,"title")); return; }
    setSaving(true); setError(null);
    const assignee = subForm.assignee==="— Unassigned —"||!subForm.assignee ? null : subForm.assignee;
    const vendor = subForm.vendor==="— None —"||!subForm.vendor ? null : subForm.vendor;
    const record = {
      id: uid("TCK"), title: subForm.title, description: null, category: subForm.category, priority: subForm.priority,
      status: "Open", site: ticket.site||null, location_detail: ticket.location_detail||null,
      target_date: subForm.target_date||null, departments: subForm.departments.length?subForm.departments:null,
      asset_id: ticket.asset_id||null, asset_name: ticket.asset_name||null, work_order_id: null,
      requested_by: ticket.requested_by, assignee, vendor, parent_ticket_id: ticket.id,
    };
    const { error: err } = await supabase.from("tickets").insert([record]);
    if (err) { setError(err.message); setSaving(false); return; }
    await supabase.from("ticket_events").insert([{ id: uid("TEV"), ticket_id: record.id, event_type: "created", note: `${t(lang,"subTicketOf")} ${ticket.title}`, by: userRole?.name||"—", department: userRole?.department||null }]);
    if (assignee) await notifyAssignee(assignee, `${t(lang,"assignedToTicket")}: ${record.title} (${record.id})`, record.id);
    await logEvent("sub_ticket_created", `${t(lang,"subTicketCreated")}: ${record.title}`);
    logAudit({ entityType: "ticket", entityId: record.id, entityLabel: record.title, action: "created", performedBy: userRole?.name, performedByRole: userRole?.role, details: `${t(lang,"subTicketOf")} ${ticket.title}`, site: record.site });
    if (ticket.status === "Open") { await supabase.from("tickets").update({ status: "In Progress" }).eq("id", ticket.id); onUpdated({ ...ticket, status: "In Progress" }); }
    if (onChildAdded) onChildAdded(record);
    setSubForm({ title: "", category: ticket.category||"General Maintenance", priority: "Medium", assignee: "", vendor: "", departments: [], target_date: "" });
    setShowSubForm(false);
    setSaving(false);
  };

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 1000, padding: 16, overflowY: "auto" }}>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, width: "100%", maxWidth: 640, marginTop: 20, marginBottom: 20 }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
          <div>
            {parentTicket && onSelectTicket && (
              <button onClick={() => onSelectTicket(parentTicket)} style={{ background: "none", border: "none", color: C.blue, cursor: "pointer", fontSize: 12, padding: 0, marginBottom: 4, display: "block" }}>↑ {t(lang,"subTicketOf")} {parentTicket.title}</button>
            )}
            <div style={{ fontSize: 17, fontWeight: 700, color: C.text }}>{ticket.title}</div>
            <div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{ticket.category||"—"} · {ticket.site||"—"}{ticket.location_detail?` · 📍 ${ticket.location_detail}`:""}{ticket.asset_name?` · ${ticket.asset_name}`:""}</div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={exportTicketPDF} title={t(lang,"exportPDF")} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 13, padding: "4px 8px" }}>📄</button>
            <button onClick={onClose} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 18, padding: "2px 10px" }}>✕</button>
          </div>
        </div>
        <div style={{ padding: 24 }}>
          <ErrBanner msg={error} onDismiss={() => setError(null)} />
          {ticket.description && <div style={{ background: C.surface, borderRadius: 8, padding: 12, fontSize: 13, color: C.subtle, marginBottom: 16, whiteSpace: "pre-wrap" }}>{ticket.description}</div>}
          <div style={{ marginBottom: 16 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <div style={{ fontSize: 11, color: C.muted, textTransform: "uppercase", fontWeight: 700 }}>📷 {t(lang,"photos")}</div>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, color: C.accent, cursor: uploadingPhoto?"not-allowed":"pointer", fontSize: 12, fontWeight: 700 }}>
                {uploadingPhoto ? "⏳..." : `+ ${t(lang,"attachPhotos")}`}
                <input type="file" accept="image/*" multiple onChange={e => e.target.files?.length && uploadPhotos([...e.target.files])} style={{ display: "none" }} disabled={uploadingPhoto} />
              </label>
            </div>
            {photos.length>0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                {photos.map(p => (
                  <a key={p.id} href={photoUrl(p)} target="_blank" rel="noreferrer">
                    <img src={photoUrl(p)} alt={p.file_name} style={{ width: 72, height: 72, objectFit: "cover", borderRadius: 8, border: `1px solid ${C.border}` }} />
                  </a>
                ))}
              </div>
            )}
          </div>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 16, fontSize: 12, color: C.muted }}>
            <span>{t(lang,"requestedBy")}: <strong style={{ color: C.text }}>{ticket.requested_by||"—"}</strong></span>
            <span>{t(lang,"priority")}: <strong style={{ color: C.text }}>{ticket.priority}</strong></span>
            {ticket.assignee && <span>{t(lang,"assignee")}: <strong style={{ color: C.text }}>{ticket.assignee}</strong></span>}
            {ticket.vendor && <span>{t(lang,"vendor")}: <strong style={{ color: C.text }}>{ticket.vendor}</strong></span>}
            {ticket.work_order_id && <span>{t(lang,"linkedWorkOrder")}: <strong style={{ color: C.text, fontFamily: "monospace" }}>{ticket.work_order_id}</strong></span>}
          </div>
          {(ticket.departments?.length>0 || ticket.target_date) && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 16 }}>
              {(ticket.departments||[]).map(d => <Badge key={d} label={d} color={C.purple} />)}
              {ticket.target_date && <Badge label={`🎯 ${fmtDate(ticket.target_date)}`} color={ticket.target_date<TODAY && !ARCHIVED_TICKET_STATUSES.includes(ticket.status) ? C.red : C.muted} />}
            </div>
          )}
          {isSupervisor && (
            <div style={{ marginBottom: 20, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: 14 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: assigning?12:0 }}>
                <div style={{ fontSize: 11, color: C.muted, textTransform: "uppercase", fontWeight: 700 }}>{t(lang,"assignTicket")}</div>
                <div style={{ display: "flex", gap: 8 }}>
                  {!assigning && <button onClick={() => setAssigning(true)} style={{ background: "none", border: "none", color: C.accent, cursor: "pointer", fontSize: 12 }}>{t(lang,"edit")}</button>}
                  {!ticket.work_order_id && <Btn small onClick={convertToWorkOrder} disabled={saving}>🔧 {t(lang,"convertToWO")}</Btn>}
                </div>
              </div>
              {assigning ? (
                <div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                    <Sel label={t(lang,"assignee")} value={assignTech} onChange={setAssignTech} options={technicianOptions} />
                    <Sel label={t(lang,"vendor")} value={assignVendor} onChange={setAssignVendor} options={vendorOptions} />
                  </div>
                  <div style={{ marginTop: 10 }}>
                    <div style={{ fontSize: 11, color: C.muted, marginBottom: 6, textTransform: "uppercase" }}>{t(lang,"departments")}</div>
                    {(departmentOptions||[]).length>0 ? (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
                        {departmentOptions.map(d => (
                          <label key={d} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12, color: C.subtle, cursor: "pointer", background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "4px 8px" }}>
                            <input type="checkbox" checked={assignDepts.includes(d)} onChange={() => toggleDept(d)} /> {d}
                          </label>
                        ))}
                      </div>
                    ) : (
                      <div style={{ fontSize: 11, color: C.muted, marginBottom: 8 }}>{t(lang,"noDepartmentsYet")}</div>
                    )}
                    <div style={{ display: "flex", gap: 6 }}>
                      <input value={customDept} onChange={e => setCustomDept(e.target.value)} placeholder={t(lang,"departmentPlaceholder")} onKeyDown={e => e.key==="Enter" && addCustomDept()}
                        style={{ flex: 1, background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "6px 10px", color: C.text, fontSize: 12 }} />
                      <Btn small variant="secondary" onClick={addCustomDept}>+ {t(lang,"add")}</Btn>
                    </div>
                    {assignDepts.length>0 && <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                      {assignDepts.map(d => <Badge key={d} label={d} color={C.purple} />)}
                    </div>}
                  </div>
                  <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                    <Btn small onClick={saveAssignment} disabled={saving}>{saving?t(lang,"saving"):t(lang,"save")}</Btn>
                    <Btn small variant="secondary" onClick={() => { setAssigning(false); setAssignTech(ticket.assignee||"— Unassigned —"); setAssignVendor(ticket.vendor||"— None —"); setAssignDepts(ticket.departments||[]); }}>{t(lang,"cancel")}</Btn>
                  </div>
                </div>
              ) : (
                <div style={{ fontSize: 12, color: (ticket.assignee||ticket.vendor||ticket.departments?.length)?C.subtle:C.muted, marginTop: 6 }}>
                  {ticket.assignee || ticket.vendor || ticket.departments?.length ? [ticket.assignee, ticket.vendor, ...(ticket.departments||[])].filter(Boolean).join(" · ") : t(lang,"unassigned")}
                </div>
              )}
            </div>
          )}
          {isSupervisor && (
            <div style={{ marginBottom: 20, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: 14 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: editingTarget?12:0 }}>
                <div style={{ fontSize: 11, color: C.muted, textTransform: "uppercase", fontWeight: 700 }}>🎯 {t(lang,"targetCompletion")}</div>
                {!editingTarget && <button onClick={() => setEditingTarget(true)} style={{ background: "none", border: "none", color: C.accent, cursor: "pointer", fontSize: 12 }}>{t(lang,"edit")}</button>}
              </div>
              {editingTarget ? (
                <div>
                  <Input value={targetDateVal} onChange={setTargetDateVal} type="date" />
                  <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                    <Btn small onClick={saveTargetDate} disabled={saving}>{saving?t(lang,"saving"):t(lang,"save")}</Btn>
                    <Btn small variant="secondary" onClick={() => { setEditingTarget(false); setTargetDateVal(ticket.target_date||""); }}>{t(lang,"cancel")}</Btn>
                  </div>
                </div>
              ) : (
                <div style={{ fontSize: 13, color: ticket.target_date?C.subtle:C.muted, marginTop: 6 }}>{ticket.target_date?fmtDate(ticket.target_date):"—"}</div>
              )}
            </div>
          )}
          {(childTickets.length>0 || isEngineer) && (
            <div style={{ marginBottom: 20, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: 14 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: (childTickets.length>0||showSubForm)?12:0 }}>
                <div style={{ fontSize: 11, color: C.muted, textTransform: "uppercase", fontWeight: 700 }}>🌳 {t(lang,"subTickets")} {childTickets.length>0?`(${childTickets.length})`:""}</div>
                {isEngineer && !showSubForm && <button onClick={() => setShowSubForm(true)} style={{ background: "none", border: "none", color: C.accent, cursor: "pointer", fontSize: 12 }}>+ {t(lang,"splitIntoSubTicket")}</button>}
              </div>
              {childTickets.length>0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: showSubForm?12:0 }}>
                  {childTickets.map(c => (
                    <div key={c.id} onClick={() => onSelectTicket && onSelectTicket(c)} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 12px", cursor: onSelectTicket?"pointer":"default" }}>
                      <div>
                        <div style={{ fontSize: 13, color: C.text, fontWeight: 600 }}>{c.title}</div>
                        <div style={{ fontSize: 11, color: C.muted, marginTop: 2 }}>{(c.departments||[]).join(", ")||c.assignee||c.vendor||t(lang,"unassigned")}</div>
                      </div>
                      <Badge label={c.status} color={ARCHIVED_TICKET_STATUSES.includes(c.status)?C.green:c.status==="In Progress"?C.blue:C.yellow} />
                    </div>
                  ))}
                </div>
              )}
              {showSubForm && (
                <div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                    <Input label={t(lang,"title")} value={subForm.title} onChange={subF("title")} />
                    <Sel label={t(lang,"category")} value={subForm.category} onChange={subF("category")} options={WO_CATEGORIES} />
                    <Sel label={t(lang,"priority")} value={subForm.priority} onChange={subF("priority")} options={["Critical","High","Medium","Low"]} />
                    <Sel label={t(lang,"assignee")} value={subForm.assignee||"— Unassigned —"} onChange={subF("assignee")} options={technicianOptions} />
                    <Sel label={t(lang,"vendor")} value={subForm.vendor||"— None —"} onChange={subF("vendor")} options={vendorOptions} />
                    <Input label={t(lang,"targetCompletion")} value={subForm.target_date} onChange={subF("target_date")} type="date" />
                  </div>
                  <div style={{ marginTop: 10 }}>
                    <div style={{ fontSize: 11, color: C.muted, marginBottom: 6, textTransform: "uppercase" }}>{t(lang,"departments")}</div>
                    {(departmentOptions||[]).length>0 ? (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                        {departmentOptions.map(d => (
                          <label key={d} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12, color: C.subtle, cursor: "pointer", background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "4px 8px" }}>
                            <input type="checkbox" checked={subForm.departments.includes(d)} onChange={() => toggleSubDept(d)} /> {d}
                          </label>
                        ))}
                      </div>
                    ) : <div style={{ fontSize: 11, color: C.muted }}>{t(lang,"noDepartmentsYet")}</div>}
                  </div>
                  <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                    <Btn small onClick={submitSubTicket} disabled={saving}>{saving?t(lang,"saving"):t(lang,"create")}</Btn>
                    <Btn small variant="secondary" onClick={() => setShowSubForm(false)}>{t(lang,"cancel")}</Btn>
                  </div>
                </div>
              )}
            </div>
          )}
          {isMaintenance && (
            <div style={{ marginBottom: childTickets.length>0 && !ARCHIVED_TICKET_STATUSES.includes(ticket.status) ? 0 : 20 }}>
              <div style={{ fontSize: 11, color: C.muted, marginBottom: 6, textTransform: "uppercase" }}>{t(lang,"status")}</div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {(childTickets.length>0 ? TICKET_STATUSES.filter(s => !ARCHIVED_TICKET_STATUSES.includes(s)) : TICKET_STATUSES).map(s => (
                  <button key={s} onClick={() => changeStatus(s)} disabled={saving} style={{ background: ticket.status===s?C.accent:C.surface, color: ticket.status===s?"#fff":C.muted, border: `1px solid ${ticket.status===s?C.accent:C.border}`, borderRadius: 6, padding: "6px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>{s}</button>
                ))}
              </div>
            </div>
          )}
          {childTickets.length>0 && !ARCHIVED_TICKET_STATUSES.includes(ticket.status) && (
            <div style={{ marginBottom: 20, marginTop: isMaintenance?10:0, fontSize: 12, color: C.muted }}>
              {allChildrenClosed ? (
                (isRequester || isAdmin) ? (
                  <Btn small onClick={() => changeStatus("Closed")} disabled={saving} color={C.green}>✅ {t(lang,"closeMainTicket")}</Btn>
                ) : `✅ ${t(lang,"awaitingRequesterClose")}`
              ) : `⏳ ${t(lang,"awaitingSubTicketsClosed")}`}
            </div>
          )}
          <div style={{ fontSize: 13, fontWeight: 700, color: C.text, marginBottom: 12 }}>{t(lang,"ticketLog")}</div>
          {loadingEvents ? <Spinner lang={lang} /> : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 16, maxHeight: 260, overflowY: "auto" }}>
              {events.length===0 && <div style={{ fontSize: 12, color: C.muted }}>—</div>}
              {events.map(ev => (
                <div key={ev.id} style={{ fontSize: 12, color: C.subtle, background: C.surface, borderRadius: 8, padding: "8px 12px" }}>
                  <div><span style={{ color: C.text, fontWeight: 600 }}>{ev.by}{ev.department?` (${ev.department})`:""}</span> · <span style={{ color: C.muted }}>{fmtDateTime(ev.at)}</span>{ev.event_type==="status_change" && <span style={{ color: C.accent }}> · {t(lang,"status")}</span>}{ev.event_type==="assignment" && <span style={{ color: C.blue }}> · {t(lang,"assignTicket")}</span>}</div>
                  {ev.note && <div style={{ marginTop: 2 }}>{ev.note}</div>}
                </div>
              ))}
            </div>
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <input value={comment} onChange={e => setComment(e.target.value)} placeholder={t(lang,"addComment")}
              style={{ flex: 1, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "9px 12px", color: C.text, fontSize: 13 }} />
            <Btn small onClick={addComment} disabled={saving||!comment.trim()}>{t(lang,"post")}</Btn>
          </div>
        </div>
      </div>
    </div>
  );
}

function Tickets({ userRole, isAdmin, isSupervisor, isMaintenance, isEngineer, technicians, assets, workOrders, setWorkOrders, vendors, lang, sites }) {
  const [tickets, setTickets] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selected, setSelected] = useState(null);
  const [statusFilter, setStatusFilter] = useState("Active");
  const [deptFilter, setDeptFilter] = useState("All");
  const [showSubTickets, setShowSubTickets] = useState(false);
  const [form, setForm] = useState({ title: "", description: "", category: "General Maintenance", priority: "Medium", site: "", asset: "", work_order_id: "", assignee: "", location_detail: "", target_date: "", departments: [] });
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));
  const [layouts, setLayouts] = useState([]);
  const [layoutPoints, setLayoutPoints] = useState([]);
  const [departmentOptions, setDepartmentOptions] = useState([]);
  const [photoFiles, setPhotoFiles] = useState([]);
  const [customDept, setCustomDept] = useState("");
  const toggleFormDept = (d) => setForm(p => ({ ...p, departments: p.departments.includes(d) ? p.departments.filter(x => x!==d) : [...p.departments, d] }));
  const addCustomFormDept = () => {
    const d = customDept.trim();
    if (!d || form.departments.includes(d)) return;
    setForm(p => ({ ...p, departments: [...p.departments, d] }));
    setCustomDept("");
  };

  useEffect(() => { loadTickets(); loadLayouts(); loadDepartments(); }, []);
  const loadTickets = async () => {
    setLoading(true);
    const { data, error: err } = await supabase.from("tickets").select("*").order("requested_at", { ascending: false });
    if (err) setError(err.message); else setTickets(data || []);
    setLoading(false);
  };
  const loadLayouts = async () => {
    const [lRes, pRes] = await Promise.all([
      supabase.from("site_layouts").select("*"),
      supabase.from("site_layout_points").select("*"),
    ]);
    setLayouts(lRes.data || []);
    setLayoutPoints(pRes.data || []);
  };
  const loadDepartments = async () => {
    const { data } = await supabase.from("user_roles").select("department").not("department", "is", null);
    setDepartmentOptions([...new Set((data||[]).map(u => u.department).filter(Boolean))].sort());
  };

  const technicianOptions = ["— Unassigned —", ...(technicians||[]).map(tc => tc.name)];
  const assetOptions = ["— None —", ...(assets||[]).filter(a => !form.site || form.site==="— Select Site —" || a.location===form.site).map(a => a.name)];
  const woOptions = ["— None —", ...(workOrders||[]).filter(w => w.status !== "Completed").map(w => w.id)];
  const activeLayout = layouts.find(l => l.site === form.site);
  const activeLayoutPoints = activeLayout ? layoutPoints.filter(p => p.site_layout_id === activeLayout.id) : [];
  const layoutImageUrl = activeLayout ? supabase.storage.from("asset-documents").getPublicUrl(activeLayout.file_path).data.publicUrl : null;

  const submit = async () => {
    if (!form.title) { setError(t(lang,"title")); return; }
    setSaving(true); setError(null);
    const assetObj = (assets||[]).find(a => a.name === form.asset);
    const record = { id: uid("TCK"), title: form.title, description: form.description||null, category: form.category, priority: form.priority, status: "Open", site: form.site||null, location_detail: form.location_detail||null, target_date: form.target_date||null, departments: form.departments.length?form.departments:null, asset_id: assetObj?.id||null, asset_name: form.asset||null, work_order_id: (form.work_order_id==="— None —"||!form.work_order_id)?null:form.work_order_id, requested_by: userRole?.name||"—", assignee: (form.assignee==="— Unassigned —"||!form.assignee)?null:form.assignee };
    const { error: err } = await supabase.from("tickets").insert([record]);
    if (err) { setError(err.message); setSaving(false); return; }
    await supabase.from("ticket_events").insert([{ id: uid("TEV"), ticket_id: record.id, event_type: "created", note: form.description||null, by: userRole?.name||"—", department: userRole?.department||null }]);
    logAudit({ entityType: "ticket", entityId: record.id, entityLabel: record.title, action: "created", performedBy: userRole?.name, performedByRole: userRole?.role, details: `${record.category||"—"} · ${record.priority}`, site: record.site });
    for (const file of photoFiles) {
      const path = `ticket-photos/${record.id}/${Date.now()}-${file.name}`;
      const { error: upErr } = await supabase.storage.from("asset-documents").upload(path, file);
      if (!upErr) await supabase.from("ticket_photos").insert([{ id: uid("TPH"), ticket_id: record.id, file_name: file.name, file_path: path, uploaded_by: userRole?.name||"—" }]);
    }
    setTickets(prev => [record, ...prev]);
    setForm({ title: "", description: "", category: "General Maintenance", priority: "Medium", site: "", asset: "", work_order_id: "", assignee: "", location_detail: "", target_date: "", departments: [] });
    setPhotoFiles([]); setCustomDept("");
    setShowForm(false);
    setSaving(false);
  };

  const childrenByParent = {};
  tickets.forEach(tk => { if (tk.parent_ticket_id) { (childrenByParent[tk.parent_ticket_id] = childrenByParent[tk.parent_ticket_id] || []).push(tk); } });
  const ticketsById = {}; tickets.forEach(tk => { ticketsById[tk.id] = tk; });

  const filtered = tickets
    .filter(tk => showSubTickets || !tk.parent_ticket_id)
    .filter(tk => statusFilter==="All" ? true : statusFilter==="Active" ? !ARCHIVED_TICKET_STATUSES.includes(tk.status) : statusFilter==="Archived" ? ARCHIVED_TICKET_STATUSES.includes(tk.status) : tk.status===statusFilter)
    .filter(tk => deptFilter==="All" || (tk.departments||[]).includes(deptFilter));

  return (
    <div>
      {selected && <TicketDetail ticket={selected} allTickets={tickets} onClose={() => setSelected(null)} onUpdated={updated => { setTickets(prev => prev.map(tk => tk.id===updated.id?updated:tk)); setSelected(updated); }} onChildAdded={child => setTickets(prev => [child, ...prev])} onSelectTicket={tk => setSelected(tk)} isMaintenance={isMaintenance} isSupervisor={isSupervisor} isEngineer={isEngineer} isAdmin={isAdmin} technicians={technicians} vendors={vendors} departmentOptions={departmentOptions} workOrders={workOrders} setWorkOrders={setWorkOrders} lang={lang} userRole={userRole} />}
      <ErrBanner msg={error} onDismiss={() => setError(null)} />
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 18, flexWrap: "wrap", gap: 10 }}>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", color: C.text, fontSize: 12 }}>
            <option value="Active">{t(lang,"activeFilter")}</option>
            <option value="Archived">{t(lang,"archived")}</option>
            <option value="All">{t(lang,"all")}</option>
            {TICKET_STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
          {departmentOptions.length>0 && (
            <select value={deptFilter} onChange={e => setDeptFilter(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", color: C.text, fontSize: 12 }}>
              <option value="All">{t(lang,"all")} {t(lang,"departments")}</option>
              {departmentOptions.map(d => <option key={d} value={d}>{d}</option>)}
            </select>
          )}
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: C.muted, cursor: "pointer" }}>
            <input type="checkbox" checked={showSubTickets} onChange={e => setShowSubTickets(e.target.checked)} /> {t(lang,"showSubTickets")}
          </label>
        </div>
        {userRole?.can_open_tickets !== false && <Btn onClick={() => setShowForm(v => !v)}>{t(lang,"newTicket")}</Btn>}
      </div>
      {userRole?.can_open_tickets === false && (
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 16, marginBottom: 18, fontSize: 13, color: C.muted }}>
          🚫 {t(lang,"noTicketPermission")}
        </div>
      )}

      {showForm && userRole?.can_open_tickets !== false && (
        <div style={{ background: C.card, border: `1px solid ${C.accent}44`, borderRadius: 10, padding: 20, marginBottom: 18 }}>
          <div style={{ color: C.accent, fontWeight: 700, marginBottom: 14, fontSize: 13, textTransform: "uppercase" }}>{t(lang,"newTicket")}</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
            <Input label={t(lang,"title")} value={form.title} onChange={f("title")} />
            <Sel label={t(lang,"category")} value={form.category} onChange={f("category")} options={WO_CATEGORIES} />
            <Sel label={t(lang,"priority")} value={form.priority} onChange={f("priority")} options={["Critical","High","Medium","Low"]} />
            <Sel label={t(lang,"site")} value={form.site||"— Select Site —"} onChange={v => { f("site")(v); f("location_detail")(""); if (v!==form.site) f("asset")(""); }} options={sites} />
            <Sel label={t(lang,"linkedAssetOptional")} value={form.asset||"— None —"} onChange={f("asset")} options={assetOptions} />
            <Sel label={t(lang,"linkedWorkOrderOptional")} value={form.work_order_id||"— None —"} onChange={f("work_order_id")} options={woOptions} />
            {isMaintenance && <Sel label={t(lang,"assignee")} value={form.assignee||"— Unassigned —"} onChange={f("assignee")} options={technicianOptions} />}
            {isSupervisor && <Input label={t(lang,"targetCompletion")} value={form.target_date} onChange={f("target_date")} type="date" />}
          </div>
          <div style={{ marginTop: 12 }}>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 6, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t(lang,"departments")}</div>
            {departmentOptions.length>0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
                {departmentOptions.map(d => (
                  <label key={d} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12, color: C.subtle, cursor: "pointer", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "4px 8px" }}>
                    <input type="checkbox" checked={form.departments.includes(d)} onChange={() => toggleFormDept(d)} /> {d}
                  </label>
                ))}
              </div>
            )}
            <div style={{ display: "flex", gap: 6 }}>
              <input value={customDept} onChange={e => setCustomDept(e.target.value)} placeholder={t(lang,"departmentPlaceholder")} onKeyDown={e => e.key==="Enter" && (e.preventDefault(), addCustomFormDept())}
                style={{ flex: 1, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "8px 10px", color: C.text, fontSize: 12 }} />
              <Btn small variant="secondary" onClick={addCustomFormDept}>+ {t(lang,"add")}</Btn>
            </div>
            {form.departments.length>0 && <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
              {form.departments.map(d => <Badge key={d} label={d} color={C.purple} />)}
            </div>}
          </div>
          <div style={{ marginTop: 12 }}>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 6, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t(lang,"specificLocation")}</div>
            {activeLayout ? (
              <div>
                <div style={{ position: "relative", display: "inline-block", maxWidth: "100%", border: `1px solid ${C.border}`, borderRadius: 8, overflow: "hidden" }}>
                  <img src={layoutImageUrl} alt={activeLayout.site} style={{ display: "block", maxWidth: "100%", maxHeight: 360 }} />
                  {activeLayoutPoints.map(p => (
                    <button key={p.id} type="button" onClick={() => f("location_detail")(p.label)}
                      title={p.label}
                      style={{ position: "absolute", left: `${p.x_pct}%`, top: `${p.y_pct}%`, transform: "translate(-50%,-50%)", width: 22, height: 22, borderRadius: "50%", border: `2px solid #fff`, background: form.location_detail===p.label?C.accent:C.red, cursor: "pointer", padding: 0 }} />
                  ))}
                </div>
                <div style={{ fontSize: 12, color: C.subtle, marginTop: 6 }}>
                  📍 {form.location_detail || t(lang,"pickLocationOnMap")}
                </div>
              </div>
            ) : (
              <Input value={form.location_detail} onChange={f("location_detail")} placeholder={t(lang,"specificLocationPlaceholder")} />
            )}
          </div>
          <div style={{ marginTop: 12 }}>
            <Textarea label={t(lang,"descriptionNotes")} value={form.description} onChange={f("description")} />
          </div>
          <div style={{ marginTop: 12 }}>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 6, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t(lang,"attachPhotos")}</div>
            <input type="file" accept="image/*" multiple onChange={e => setPhotoFiles([...(e.target.files||[])])}
              style={{ fontSize: 12, color: C.subtle }} />
            {photoFiles.length>0 && <div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{photoFiles.length} {t(lang,"filesSelected")}</div>}
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
            <Btn onClick={submit} disabled={saving}>{saving?t(lang,"saving"):t(lang,"create")}</Btn>
            <Btn variant="secondary" onClick={() => setShowForm(false)}>{t(lang,"cancel")}</Btn>
          </div>
        </div>
      )}

      {loading ? <Spinner lang={lang} /> : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {filtered.map(tk => (
            <div key={tk.id} onClick={() => setSelected(tk)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 16, cursor: "pointer", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <div>
                {tk.parent_ticket_id && (
                  <div style={{ fontSize: 11, color: C.blue, marginBottom: 3 }}>↳ {t(lang,"subTicketOf")} {ticketsById[tk.parent_ticket_id]?.title || tk.parent_ticket_id}</div>
                )}
                <div style={{ fontSize: 14, fontWeight: 700, color: C.text }}>{tk.title}</div>
                <div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{tk.category||"—"}{tk.site?` · ${tk.site}`:""}{tk.location_detail?` · 📍 ${tk.location_detail}`:""}{tk.asset_name?` · ${tk.asset_name}`:""} · {fmtDateTime(tk.requested_at)}</div>
                {(tk.departments?.length>0 || tk.target_date || childrenByParent[tk.id]?.length>0) && (
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
                    {(tk.departments||[]).map(d => <Badge key={d} label={d} color={C.purple} />)}
                    {tk.target_date && <Badge label={`🎯 ${fmtDate(tk.target_date)}`} color={tk.target_date<TODAY && !ARCHIVED_TICKET_STATUSES.includes(tk.status) ? C.red : C.muted} />}
                    {childrenByParent[tk.id]?.length>0 && <Badge label={`🌳 ${childrenByParent[tk.id].filter(c => ARCHIVED_TICKET_STATUSES.includes(c.status)).length}/${childrenByParent[tk.id].length} ${t(lang,"subTicketsClosed")}`} color={C.blue} />}
                  </div>
                )}
              </div>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <Badge label={tk.priority} color={{Critical:C.red,High:C.accent,Medium:C.yellow,Low:C.muted}[tk.priority]||C.muted} />
                <Badge label={tk.status} color={tk.status==="Resolved"||tk.status==="Closed"?C.green:tk.status==="In Progress"?C.blue:C.yellow} />
              </div>
            </div>
          ))}
          {filtered.length===0 && <div style={{ textAlign: "center", padding: 40, color: C.muted, fontSize: 13 }}>{t(lang,"noTicketsFound")}</div>}
        </div>
      )}
    </div>
  );
}
function AssetDocumentsModal({ asset, onClose, lang, userRole, isAdmin }) {
  const [docs, setDocs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState(null);
  const [docType, setDocType] = useState("Manual");
  const [notes, setNotes] = useState("");
  const DOC_TYPES = ["Manual","IQ","OQ","Certificate","Other"];

  useEffect(() => { loadDocs(); }, [asset.id]);

  const loadDocs = async () => {
    setLoading(true);
    const { data } = await supabase.from("asset_documents").select("*").eq("asset_id", asset.id).order("uploaded_at", { ascending: false });
    setDocs(data || []);
    setLoading(false);
  };

  const uploadDoc = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    if (file.size > 15 * 1024 * 1024) { setError(t(lang,"maxFileSize")); return; }
    setUploading(true); setError(null);
    const path = `${asset.id}/${Date.now()}-${file.name}`;
    const { error: upErr } = await supabase.storage.from("asset-documents").upload(path, file);
    if (upErr) { setError(upErr.message); setUploading(false); return; }
    const record = { id: uid("DOC"), asset_id: asset.id, asset_name: asset.name, document_type: docType, file_name: file.name, file_path: path, notes: notes||null, uploaded_by: userRole?.name||"—" };
    const { error: err } = await supabase.from("asset_documents").insert([record]);
    if (err) { setError(err.message); } else { setDocs(prev => [record, ...prev]); setNotes(""); }
    setUploading(false);
  };

  const deleteDoc = async (doc) => {
    await supabase.storage.from("asset-documents").remove([doc.file_path]);
    await supabase.from("asset_documents").delete().eq("id", doc.id);
    setDocs(prev => prev.filter(d => d.id !== doc.id));
  };

  const docUrl = (doc) => supabase.storage.from("asset-documents").getPublicUrl(doc.file_path).data.publicUrl;

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 1000, padding: 16, overflowY: "auto" }}>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, width: "100%", maxWidth: 680, marginTop: 20, marginBottom: 20 }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
          <div><div style={{ fontSize: 17, fontWeight: 700, color: C.text }}>📄 {t(lang,"documents")} — {asset.name}</div></div>
          <button onClick={onClose} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 18, padding: "2px 10px" }}>✕</button>
        </div>
        <div style={{ padding: 24 }}>
          <ErrBanner msg={error} onDismiss={() => setError(null)} />
          <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: 16, marginBottom: 20 }}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 10, marginBottom: 10 }}>
              <Sel label={t(lang,"documentType")} value={docType} onChange={setDocType} options={DOC_TYPES} />
              <Input label={t(lang,"notes")} value={notes} onChange={setNotes} />
            </div>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 8, background: C.accent, color: "#fff", borderRadius: 6, padding: "10px 20px", fontSize: 13, fontWeight: 700, cursor: uploading?"not-allowed":"pointer", opacity: uploading?0.7:1 }}>
              {uploading ? "⏳..." : `📄 ${t(lang,"upload")}`}
              <input type="file" onChange={uploadDoc} style={{ display: "none" }} disabled={uploading} />
            </label>
          </div>
          {loading ? <Spinner lang={lang} /> : docs.length === 0 ? (
            <div style={{ textAlign: "center", padding: 32, color: C.muted, fontSize: 13, border: `2px dashed ${C.border}`, borderRadius: 10 }}>{t(lang,"noDocumentsYet")}</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {docs.map(doc => (
                <div key={doc.id} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 8, padding: "12px 14px", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                  <div>
                    <div style={{ fontSize: 13, color: C.text, fontWeight: 600 }}>{doc.file_name}</div>
                    <div style={{ fontSize: 11, color: C.muted, marginTop: 2 }}>{doc.document_type} · {doc.uploaded_by} · {fmtDateTime(doc.uploaded_at)}{doc.notes?` · ${doc.notes}`:""}</div>
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <Btn small onClick={() => window.open(docUrl(doc), "_blank")}>{t(lang,"view")}</Btn>
                    {isAdmin && <Btn small variant="danger" onClick={() => deleteDoc(doc)}>{t(lang,"del")}</Btn>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function SiteDocumentsModal({ site, onClose, lang, userRole, isAdmin }) {
  const [docs, setDocs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState(null);
  const [docType, setDocType] = useState("Operational License");
  const [otherLabel, setOtherLabel] = useState("");
  const [issueDate, setIssueDate] = useState("");
  const [expiryDate, setExpiryDate] = useState("");
  const [notes, setNotes] = useState("");
  const SITE_DOC_TYPES = ["Operational License","Approved Layout","Fire Safety Certificate","Civil Defense Permit","Environmental Permit","Other"];

  useEffect(() => { loadDocs(); }, [site]);

  const loadDocs = async () => {
    setLoading(true);
    const { data } = await supabase.from("site_documents").select("*").eq("site", site).order("uploaded_at", { ascending: false });
    setDocs(data || []);
    setLoading(false);
  };

  const uploadDoc = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    if (docType==="Other" && !otherLabel.trim()) { setError(t(lang,"otherDocumentTypeRequired")); e.target.value = ""; return; }
    if (file.size > 15 * 1024 * 1024) { setError(t(lang,"maxFileSize")); return; }
    setUploading(true); setError(null);
    const path = `sites/${site}/${Date.now()}-${file.name}`;
    const { error: upErr } = await supabase.storage.from("asset-documents").upload(path, file);
    if (upErr) { setError(upErr.message); setUploading(false); return; }
    const finalDocType = docType==="Other" ? otherLabel.trim() : docType;
    const record = { id: uid("SDOC"), site, document_type: finalDocType, file_name: file.name, file_path: path, issue_date: issueDate||null, expiry_date: expiryDate||null, notes: notes||null, uploaded_by: userRole?.name||"—" };
    const { error: err } = await supabase.from("site_documents").insert([record]);
    if (err) { setError(err.message); } else { setDocs(prev => [record, ...prev]); logAudit({ entityType: "site_document", entityId: record.id, entityLabel: finalDocType, action: "uploaded", performedBy: userRole?.name, performedByRole: userRole?.role, details: `${record.file_name}${expiryDate?` · Expires: ${expiryDate}`:""}`, site }); setNotes(""); setIssueDate(""); setExpiryDate(""); setOtherLabel(""); }
    setUploading(false);
    e.target.value = "";
  };

  const deleteDoc = async (doc) => {
    await supabase.storage.from("asset-documents").remove([doc.file_path]);
    await supabase.from("site_documents").delete().eq("id", doc.id);
    setDocs(prev => prev.filter(d => d.id !== doc.id));
    logAudit({ entityType: "site_document", entityId: doc.id, entityLabel: doc.document_type, action: "deleted", performedBy: userRole?.name, performedByRole: userRole?.role, details: doc.file_name, site });
  };

  const docUrl = (doc) => supabase.storage.from("asset-documents").getPublicUrl(doc.file_path).data.publicUrl;

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 1000, padding: 16, overflowY: "auto" }}>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, width: "100%", maxWidth: 680, marginTop: 20, marginBottom: 20 }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
          <div><div style={{ fontSize: 17, fontWeight: 700, color: C.text }}>📁 {t(lang,"siteDocuments")} — {site}</div></div>
          <button onClick={onClose} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 18, padding: "2px 10px" }}>✕</button>
        </div>
        <div style={{ padding: 24 }}>
          <ErrBanner msg={error} onDismiss={() => setError(null)} />
          <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: 16, marginBottom: 20 }}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 10, marginBottom: 10 }}>
              <Sel label={t(lang,"documentType")} value={docType} onChange={setDocType} options={SITE_DOC_TYPES} />
              {docType==="Other" && <Input label={t(lang,"otherDocumentType")} value={otherLabel} onChange={setOtherLabel} placeholder={t(lang,"otherDocumentTypePlaceholder")} />}
              <Input label={t(lang,"issueDate")} value={issueDate} onChange={setIssueDate} type="date" />
              <Input label={t(lang,"expiryDate")} value={expiryDate} onChange={setExpiryDate} type="date" />
              <Input label={t(lang,"notes")} value={notes} onChange={setNotes} />
            </div>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 8, background: C.accent, color: "#fff", borderRadius: 6, padding: "10px 20px", fontSize: 13, fontWeight: 700, cursor: uploading?"not-allowed":"pointer", opacity: uploading?0.7:1 }}>
              {uploading ? "⏳..." : `📄 ${t(lang,"upload")}`}
              <input type="file" onChange={uploadDoc} style={{ display: "none" }} disabled={uploading} />
            </label>
          </div>
          {loading ? <Spinner lang={lang} /> : docs.length === 0 ? (
            <div style={{ textAlign: "center", padding: 32, color: C.muted, fontSize: 13, border: `2px dashed ${C.border}`, borderRadius: 10 }}>{t(lang,"noSiteDocumentsYet")}</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {docs.map(doc => {
                const expired = doc.expiry_date && doc.expiry_date < TODAY;
                const expiringSoon = doc.expiry_date && !expired && doc.expiry_date <= new Date(Date.now()+30*24*60*60*1000).toISOString().split("T")[0];
                return (
                  <div key={doc.id} style={{ background: C.surface, border: `1px solid ${expired?C.red+"44":expiringSoon?C.yellow+"44":C.border}`, borderRadius: 8, padding: "12px 14px", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <div style={{ fontSize: 13, color: C.text, fontWeight: 600 }}>{doc.document_type} — {doc.file_name}</div>
                      <div style={{ fontSize: 11, color: C.muted, marginTop: 2 }}>
                        {doc.uploaded_by} · {fmtDateTime(doc.uploaded_at)}
                        {doc.issue_date && ` · ${t(lang,"issueDate")}: ${fmtDate(doc.issue_date)}`}
                        {doc.expiry_date && ` · ${t(lang,"expiryDate")}: ${fmtDate(doc.expiry_date)}`}
                        {doc.notes ? ` · ${doc.notes}` : ""}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      {expired && <Badge label={t(lang,"expired")} color={C.red} />}
                      {expiringSoon && <Badge label={t(lang,"expiringSoon")} color={C.yellow} />}
                      <Btn small onClick={() => window.open(docUrl(doc), "_blank")}>{t(lang,"view")}</Btn>
                      {isAdmin && <Btn small variant="danger" onClick={() => deleteDoc(doc)}>{t(lang,"del")}</Btn>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function InsurancePoliciesModal({ asset, onClose, lang }) {
  const [policies, setPolicies] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => { loadPolicies(); }, [asset.id]);

  const loadPolicies = async () => {
    setLoading(true);
    const { data: links } = await supabase.from("insurance_policy_assets").select("policy_id").eq("asset_id", asset.id);
    const ids = [...new Set((links||[]).map(l => l.policy_id))];
    if (!ids.length) { setPolicies([]); setLoading(false); return; }
    const { data } = await supabase.from("insurance_policies").select("*").in("id", ids).order("expiry_date", { ascending: true });
    setPolicies(data || []);
    setLoading(false);
  };

  const docUrl = (p) => p.file_path ? supabase.storage.from("asset-documents").getPublicUrl(p.file_path).data.publicUrl : null;

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 1000, padding: 16, overflowY: "auto" }}>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, width: "100%", maxWidth: 680, marginTop: 20, marginBottom: 20 }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
          <div><div style={{ fontSize: 17, fontWeight: 700, color: C.text }}>🛡️ {t(lang,"insurance")} — {asset.name}</div><div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{t(lang,"manageInInsuranceTab")}</div></div>
          <button onClick={onClose} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 18, padding: "2px 10px" }}>✕</button>
        </div>
        <div style={{ padding: 24 }}>
          {loading ? <Spinner lang={lang} /> : policies.length === 0 ? (
            <div style={{ textAlign: "center", padding: 32, color: C.muted, fontSize: 13, border: `2px dashed ${C.border}`, borderRadius: 10 }}>{t(lang,"noPoliciesYet")}</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {policies.map(p => (
                <div key={p.id} style={{ background: C.surface, border: `1px solid ${p.expiry_date && p.expiry_date < TODAY ? C.red+"44" : C.border}`, borderRadius: 8, padding: "12px 14px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <div style={{ fontSize: 13, color: C.text, fontWeight: 600 }}>{p.provider} {p.policy_number?`(${p.policy_number})`:""}</div>
                      <div style={{ fontSize: 11, color: C.muted, marginTop: 2 }}>{p.coverage_type||"—"} · {p.start_date?fmtDate(p.start_date):"—"} → {p.expiry_date?fmtDate(p.expiry_date):"—"}{p.premium?` · $${p.premium}`:""}</div>
                      {p.notes && <div style={{ fontSize: 12, color: C.subtle, marginTop: 4 }}>{p.notes}</div>}
                      {docUrl(p) && <button onClick={() => window.open(docUrl(p), "_blank")} style={{ background: "none", border: "none", color: C.accent, cursor: "pointer", fontSize: 12, padding: 0, marginTop: 4 }}>📄 {p.file_name}</button>}
                    </div>
                    {p.expiry_date && p.expiry_date < TODAY && <Badge label={t(lang,"expired")} color={C.red} />}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function InsuranceManagement({ assets, isAdmin, lang, sites }) {
  const [policies, setPolicies] = useState([]);
  const [links, setLinks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState(null);
  const [assetSearch, setAssetSearch] = useState("");
  const [assetSiteFilter, setAssetSiteFilter] = useState("All");
  const [assetCatFilter, setAssetCatFilter] = useState("All");
  const [selectedAssetIds, setSelectedAssetIds] = useState([]);
  const [pendingFile, setPendingFile] = useState(null);
  const [editingCoverage, setEditingCoverage] = useState(null);
  const [coverageSelected, setCoverageSelected] = useState([]);
  const [coverageSearch, setCoverageSearch] = useState("");
  const [coverageSiteFilter, setCoverageSiteFilter] = useState("All");
  const [coverageCatFilter, setCoverageCatFilter] = useState("All");
  const [form, setForm] = useState({ provider: "", policy_number: "", coverage_type: "", start_date: "", expiry_date: "", premium: "", notes: "" });
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));

  useEffect(() => { loadAll(); }, []);

  const loadAll = async () => {
    setLoading(true);
    const [pRes, lRes] = await Promise.all([
      supabase.from("insurance_policies").select("*").order("expiry_date", { ascending: true }),
      supabase.from("insurance_policy_assets").select("*"),
    ]);
    setPolicies(pRes.data || []);
    setLinks(lRes.data || []);
    setLoading(false);
  };

  const coveredAssetsFor = (policyId) => links.filter(l => l.policy_id === policyId);
  const docUrl = (p) => p.file_path ? supabase.storage.from("asset-documents").getPublicUrl(p.file_path).data.publicUrl : null;
  const toggleAsset = (id) => setSelectedAssetIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  const toggleCoverageAsset = (id) => setCoverageSelected(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);

  const submit = async () => {
    if (!form.provider) { setError(t(lang,"provider")); return; }
    if (selectedAssetIds.length === 0) { setError(t(lang,"selectAtLeastOneAsset")); return; }
    setSaving(true); setError(null);
    const policyId = uid("INS");
    let filePath = null, fileName = null;
    if (pendingFile) {
      setUploading(true);
      const path = `policy-docs/${policyId}/${pendingFile.name}`;
      const { error: upErr } = await supabase.storage.from("asset-documents").upload(path, pendingFile);
      setUploading(false);
      if (upErr) { setError(upErr.message); setSaving(false); return; }
      filePath = path; fileName = pendingFile.name;
    }
    const record = { id: policyId, provider: form.provider, policy_number: form.policy_number||null, coverage_type: form.coverage_type||null, start_date: form.start_date||null, expiry_date: form.expiry_date||null, premium: form.premium?parseFloat(form.premium):null, notes: form.notes||null, file_name: fileName, file_path: filePath };
    const { error: err } = await supabase.from("insurance_policies").insert([record]);
    if (err) { setError(err.message); setSaving(false); return; }
    const linkRecords = selectedAssetIds.map(aid => { const a = assets.find(x => x.id===aid); return { id: uid("IPA"), policy_id: policyId, asset_id: aid, asset_name: a?.name||"" }; });
    const { error: linkErr } = await supabase.from("insurance_policy_assets").insert(linkRecords);
    if (linkErr) { setError(linkErr.message); setSaving(false); return; }
    setPolicies(prev => [...prev, record]);
    setLinks(prev => [...prev, ...linkRecords]);
    setForm({ provider: "", policy_number: "", coverage_type: "", start_date: "", expiry_date: "", premium: "", notes: "" });
    setSelectedAssetIds([]); setPendingFile(null); setAssetSearch(""); setAssetSiteFilter("All"); setAssetCatFilter("All");
    setShowForm(false);
    setSaving(false);
  };

  const deletePolicy = async (id) => {
    await supabase.from("insurance_policy_assets").delete().eq("policy_id", id);
    await supabase.from("insurance_policies").delete().eq("id", id);
    setPolicies(prev => prev.filter(p => p.id !== id));
    setLinks(prev => prev.filter(l => l.policy_id !== id));
  };

  const openCoverageEditor = (policy) => {
    setEditingCoverage(policy.id);
    setCoverageSelected(coveredAssetsFor(policy.id).map(l => l.asset_id));
    setCoverageSearch(""); setCoverageSiteFilter("All"); setCoverageCatFilter("All");
  };

  const saveCoverage = async (policyId) => {
    setSaving(true); setError(null);
    const current = coveredAssetsFor(policyId).map(l => l.asset_id);
    const toAdd = coverageSelected.filter(id => !current.includes(id));
    const toRemove = current.filter(id => !coverageSelected.includes(id));
    if (toRemove.length) await supabase.from("insurance_policy_assets").delete().eq("policy_id", policyId).in("asset_id", toRemove);
    if (toAdd.length) {
      const newLinks = toAdd.map(aid => { const a = assets.find(x => x.id===aid); return { id: uid("IPA"), policy_id: policyId, asset_id: aid, asset_name: a?.name||"" }; });
      const { error: err } = await supabase.from("insurance_policy_assets").insert(newLinks);
      if (err) { setError(err.message); setSaving(false); return; }
    }
    await loadAll();
    setEditingCoverage(null);
    setSaving(false);
  };

  const AssetPicker = ({ selected, onToggle, search, onSearch, siteFilter, onSiteFilter, catFilter, onCatFilter }) => (
    <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: 12 }}>
      <div style={{ display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
        <input value={search} onChange={e => onSearch(e.target.value)} placeholder={t(lang,"searchAssets")}
          style={{ flex: 1, minWidth: 160, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", color: C.text, fontSize: 12 }} />
        {onSiteFilter && (
          <select value={siteFilter} onChange={e => onSiteFilter(e.target.value)} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", color: C.text, fontSize: 12 }}>
            <option value="All">{t(lang,"all")} {t(lang,"site")}</option>
            {sites.filter(s => s !== "— Select Site —").map(s => <option key={s}>{s}</option>)}
          </select>
        )}
        {onCatFilter && (
          <select value={catFilter} onChange={e => onCatFilter(e.target.value)} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", color: C.text, fontSize: 12 }}>
            <option value="All">{t(lang,"all")} {t(lang,"category")}</option>
            {WO_CATEGORIES.map(c => <option key={c}>{c}</option>)}
          </select>
        )}
      </div>
      <div style={{ fontSize: 11, color: C.muted, marginBottom: 8 }}>{selected.length} {t(lang,"selected")}</div>
      <div style={{ maxHeight: 220, overflowY: "auto", display: "flex", flexDirection: "column", gap: 4 }}>
        {assets.filter(a => (!search || a.name.toLowerCase().includes(search.toLowerCase())) && (!siteFilter || siteFilter==="All" || a.location===siteFilter) && (!catFilter || catFilter==="All" || a.category===catFilter)).map(a => (
          <label key={a.id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: C.subtle, cursor: "pointer", padding: "4px 6px" }}>
            <input type="checkbox" checked={selected.includes(a.id)} onChange={() => onToggle(a.id)} />
            {a.name} <span style={{ color: C.muted }}>({a.location})</span>
          </label>
        ))}
      </div>
    </div>
  );

  return (
    <div>
      <ErrBanner msg={error} onDismiss={() => setError(null)} />
      <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 18 }}>
        <Btn onClick={() => setShowForm(v => !v)}>{t(lang,"newPolicy")}</Btn>
      </div>
      {showForm && (
        <div style={{ background: C.card, border: `1px solid ${C.accent}44`, borderRadius: 10, padding: 20, marginBottom: 20 }}>
          <div style={{ color: C.accent, fontWeight: 700, marginBottom: 14, fontSize: 13, textTransform: "uppercase" }}>{t(lang,"newPolicy")}</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 10 }}>
            <Input label={t(lang,"provider")} value={form.provider} onChange={f("provider")} />
            <Input label={t(lang,"policyNumber")} value={form.policy_number} onChange={f("policy_number")} />
            <Input label={t(lang,"coverageType")} value={form.coverage_type} onChange={f("coverage_type")} />
            <Input label={t(lang,"startDate")} value={form.start_date} onChange={f("start_date")} type="date" />
            <Input label={t(lang,"expiryDate")} value={form.expiry_date} onChange={f("expiry_date")} type="date" />
            <Input label={t(lang,"premium")} value={form.premium} onChange={f("premium")} type="number" />
          </div>
          <div style={{ marginTop: 10 }}>
            <Textarea label={t(lang,"notes")} value={form.notes} onChange={f("notes")} />
          </div>
          <div style={{ marginTop: 10 }}>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase" }}>{t(lang,"policyDocument")}</div>
            <input type="file" onChange={e => setPendingFile(e.target.files[0]||null)} style={{ fontSize: 12, color: C.subtle }} />
          </div>
          <div style={{ marginTop: 16 }}>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 6, textTransform: "uppercase" }}>{t(lang,"coveredAssets")}</div>
            <AssetPicker selected={selectedAssetIds} onToggle={toggleAsset} search={assetSearch} onSearch={setAssetSearch} siteFilter={assetSiteFilter} onSiteFilter={setAssetSiteFilter} catFilter={assetCatFilter} onCatFilter={setAssetCatFilter} />
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
            <Btn onClick={submit} disabled={saving||uploading}>{saving||uploading?t(lang,"saving"):t(lang,"create")}</Btn>
            <Btn variant="secondary" onClick={() => setShowForm(false)}>{t(lang,"cancel")}</Btn>
          </div>
        </div>
      )}
      {loading ? <Spinner lang={lang} /> : policies.length === 0 ? (
        <div style={{ textAlign: "center", padding: 40, color: C.muted, fontSize: 13 }}>{t(lang,"noPoliciesYet")}</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {policies.map(p => (
            <div key={p.id} style={{ background: C.card, border: `1px solid ${p.expiry_date && p.expiry_date < TODAY ? C.red+"44" : C.border}`, borderRadius: 10, padding: 18 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 10 }}>
                <div>
                  <div style={{ fontSize: 14, color: C.text, fontWeight: 700 }}>{p.provider} {p.policy_number?`(${p.policy_number})`:""}</div>
                  <div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{p.coverage_type||"—"} · {p.start_date?fmtDate(p.start_date):"—"} → {p.expiry_date?fmtDate(p.expiry_date):"—"}{p.premium?` · $${p.premium}`:""}</div>
                  {p.notes && <div style={{ fontSize: 12, color: C.subtle, marginTop: 6 }}>{p.notes}</div>}
                  {docUrl(p) && <button onClick={() => window.open(docUrl(p), "_blank")} style={{ background: "none", border: "none", color: C.accent, cursor: "pointer", fontSize: 12, padding: 0, marginTop: 6 }}>📄 {p.file_name}</button>}
                </div>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  {p.expiry_date && p.expiry_date < TODAY && <Badge label={t(lang,"expired")} color={C.red} />}
                  {isAdmin && <Btn small variant="danger" onClick={() => deletePolicy(p.id)}>{t(lang,"del")}</Btn>}
                </div>
              </div>
              <div style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${C.border}` }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, color: C.text }}>{t(lang,"coveredAssets")} ({coveredAssetsFor(p.id).length})</div>
                  <Btn small variant="secondary" onClick={() => editingCoverage===p.id ? setEditingCoverage(null) : openCoverageEditor(p)}>{editingCoverage===p.id ? t(lang,"cancel") : t(lang,"editCoverage")}</Btn>
                </div>
                {editingCoverage===p.id ? (
                  <div>
                    <AssetPicker selected={coverageSelected} onToggle={toggleCoverageAsset} search={coverageSearch} onSearch={setCoverageSearch} siteFilter={coverageSiteFilter} onSiteFilter={setCoverageSiteFilter} catFilter={coverageCatFilter} onCatFilter={setCoverageCatFilter} />
                    <div style={{ marginTop: 10 }}>
                      <Btn small onClick={() => saveCoverage(p.id)} disabled={saving}>{saving?t(lang,"saving"):t(lang,"save")}</Btn>
                    </div>
                  </div>
                ) : (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {coveredAssetsFor(p.id).map(l => <Badge key={l.id} label={l.asset_name} color={C.muted} />)}
                    {coveredAssetsFor(p.id).length===0 && <span style={{ fontSize: 12, color: C.muted }}>{t(lang,"noAssetsLinked")}</span>}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function PurchaseOrders({ assets, isAdmin, lang, userRole }) {
  const [pos, setPos] = useState([]);
  const [items, setItems] = useState([]);
  const [pendingParts, setPendingParts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [form, setForm] = useState({ po_number: "", vendor: "", order_date: TODAY, notes: "" });
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));
  const [selectedPending, setSelectedPending] = useState([]);
  const [manualItems, setManualItems] = useState([]);
  const [itemDraft, setItemDraft] = useState({ part_name: "", part_number: "", model: "", asset_name: "", quantity: "1", unit_cost: "" });
  const itf = (k) => (v) => setItemDraft(p => ({ ...p, [k]: v }));

  useEffect(() => { loadAll(); }, []);

  const loadAll = async () => {
    setLoading(true);
    const [poRes, itemRes, spRes] = await Promise.all([
      supabase.from("purchase_orders").select("*").order("created_at", { ascending: false }),
      supabase.from("purchase_order_items").select("*"),
      supabase.from("spare_parts").select("*").eq("fulfillment_type", "Order").eq("approval_status", "Approved"),
    ]);
    const linkedIds = new Set((itemRes.data || []).filter(i => i.spare_part_id).map(i => i.spare_part_id));
    setPos(poRes.data || []);
    setItems(itemRes.data || []);
    setPendingParts((spRes.data || []).filter(p => !linkedIds.has(p.id)));
    setLoading(false);
  };

  const itemsFor = (poId) => items.filter(i => i.po_id === poId);
  const poTotal = (poId) => itemsFor(poId).reduce((s, i) => s + (i.total_cost || 0), 0);
  const togglePending = (id) => setSelectedPending(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);

  const addManualItem = () => {
    if (!itemDraft.part_name) return;
    setManualItems(prev => [...prev, { ...itemDraft, quantity: parseFloat(itemDraft.quantity) || 1, unit_cost: parseFloat(itemDraft.unit_cost) || 0 }]);
    setItemDraft({ part_name: "", part_number: "", model: "", asset_name: "", quantity: "1", unit_cost: "" });
  };
  const removeManualItem = (i) => setManualItems(prev => prev.filter((_, idx) => idx !== i));

  const submit = async () => {
    if (!form.vendor) { setError(t(lang, "poVendor")); return; }
    if (selectedPending.length === 0 && manualItems.length === 0) { setError(t(lang, "poLineItems")); return; }
    setSaving(true); setError(null);
    const poId = uid("PO");
    const record = { id: poId, po_number: form.po_number || null, vendor: form.vendor, status: "Requested", order_date: form.order_date || null, notes: form.notes || null, created_at: new Date().toISOString() };
    const { error: err } = await supabase.from("purchase_orders").insert([record]);
    if (err) { setError(err.message); setSaving(false); return; }
    logAudit({ entityType: "purchase_order", entityId: poId, entityLabel: form.po_number||poId, action: "created", performedBy: userRole?.name, performedByRole: userRole?.role, details: `Vendor: ${form.vendor}` });
    const pendingRecords = pendingParts.filter(p => selectedPending.includes(p.id)).map(p => {
      const asset = assets.find(a => a.id === p.asset_id);
      return { id: uid("POI"), po_id: poId, spare_part_id: p.id, part_name: p.part_name, part_number: p.part_number || null, model: asset?.model || null, asset_id: p.asset_id || null, asset_name: asset?.name || null, quantity: p.quantity, unit_cost: p.unit_cost, total_cost: (p.quantity || 1) * (p.unit_cost || 0) };
    });
    const manualRecords = manualItems.map(m => ({ id: uid("POI"), po_id: poId, spare_part_id: null, part_name: m.part_name, part_number: m.part_number || null, model: m.model || null, asset_id: null, asset_name: m.asset_name || null, quantity: m.quantity, unit_cost: m.unit_cost, total_cost: m.quantity * m.unit_cost }));
    const allItems = [...pendingRecords, ...manualRecords];
    const { error: itemErr } = await supabase.from("purchase_order_items").insert(allItems);
    if (itemErr) { setError(itemErr.message); setSaving(false); return; }
    setPos(prev => [record, ...prev]);
    setItems(prev => [...prev, ...allItems]);
    setPendingParts(prev => prev.filter(p => !selectedPending.includes(p.id)));
    setForm({ po_number: "", vendor: "", order_date: TODAY, notes: "" });
    setSelectedPending([]); setManualItems([]); setShowForm(false); setSaving(false);
  };

  const updateStatus = async (poId, status) => {
    const target = pos.find(p => p.id===poId);
    await supabase.from("purchase_orders").update({ status }).eq("id", poId);
    setPos(prev => prev.map(p => p.id === poId ? { ...p, status } : p));
    if (target && target.status!==status) logAudit({ entityType: "purchase_order", entityId: poId, entityLabel: target.po_number||poId, action: "status_changed", performedBy: userRole?.name, performedByRole: userRole?.role, details: `Status: ${target.status} → ${status}` });
  };

  const deletePO = async (poId) => {
    await supabase.from("purchase_order_items").delete().eq("po_id", poId);
    await supabase.from("purchase_orders").delete().eq("id", poId);
    await loadAll();
  };

  return (
    <div>
      <ErrBanner msg={error} onDismiss={() => setError(null)} />
      <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 18 }}>
        <Btn onClick={() => setShowForm(v => !v)}>{t(lang, "newPO")}</Btn>
      </div>
      {showForm && (
        <div style={{ background: C.card, border: `1px solid ${C.accent}44`, borderRadius: 10, padding: 20, marginBottom: 20 }}>
          <div style={{ color: C.accent, fontWeight: 700, marginBottom: 14, fontSize: 13, textTransform: "uppercase" }}>{t(lang, "newPO")}</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 10 }}>
            <Input label={t(lang, "poNumber")} value={form.po_number} onChange={f("po_number")} />
            <Input label={t(lang, "poVendor")} value={form.vendor} onChange={f("vendor")} />
            <Input label={t(lang, "orderDate")} value={form.order_date} onChange={f("order_date")} type="date" />
          </div>
          <div style={{ marginTop: 10 }}>
            <Textarea label={t(lang, "notes")} value={form.notes} onChange={f("notes")} />
          </div>

          <div style={{ marginTop: 16 }}>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 6, textTransform: "uppercase" }}>{t(lang, "pendingPartsToOrder")}</div>
            {pendingParts.length === 0 ? (
              <div style={{ fontSize: 12, color: C.muted, padding: 10, border: `1px dashed ${C.border}`, borderRadius: 8 }}>{t(lang, "noPendingParts")}</div>
            ) : (
              <div style={{ maxHeight: 180, overflowY: "auto", display: "flex", flexDirection: "column", gap: 4, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 8, padding: 10 }}>
                {pendingParts.map(p => {
                  const asset = assets.find(a => a.id === p.asset_id);
                  return (
                    <label key={p.id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: C.subtle, cursor: "pointer", padding: "4px 6px" }}>
                      <input type="checkbox" checked={selectedPending.includes(p.id)} onChange={() => togglePending(p.id)} />
                      {p.part_name} {p.part_number ? `(${p.part_number})` : ""} — {asset?.name || "—"} · {t(lang, "quantity")}: {p.quantity} · ${p.unit_cost || 0}
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <div style={{ marginTop: 16 }}>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 6, textTransform: "uppercase" }}>{t(lang, "manualLineItem")}</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 8 }}>
              <Input label={t(lang, "partName")} value={itemDraft.part_name} onChange={itf("part_name")} />
              <Input label={t(lang, "partNumber")} value={itemDraft.part_number} onChange={itf("part_number")} />
              <Input label={t(lang, "modelOptional")} value={itemDraft.model} onChange={itf("model")} />
              <div>
                <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase" }}>{t(lang, "assetOptional")}</div>
                <input list="po-assets" value={itemDraft.asset_name} onChange={e => itf("asset_name")(e.target.value)}
                  style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "9px", color: C.text, fontSize: 13, boxSizing: "border-box" }} />
                <datalist id="po-assets">{assets.map(a => <option key={a.id} value={a.name} />)}</datalist>
              </div>
              <Input label={t(lang, "quantity")} value={itemDraft.quantity} onChange={itf("quantity")} type="number" />
              <Input label={t(lang, "unitCostLabel")} value={itemDraft.unit_cost} onChange={itf("unit_cost")} type="number" />
            </div>
            <div style={{ marginTop: 8 }}>
              <Btn small variant="secondary" onClick={addManualItem}>+ {t(lang, "addLineItem")}</Btn>
            </div>
            {manualItems.length > 0 && (
              <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 4 }}>
                {manualItems.map((m, i) => (
                  <div key={i} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12, color: C.subtle, background: C.surface, borderRadius: 6, padding: "6px 10px" }}>
                    <span>{m.part_name} · {m.model || m.asset_name || "—"} · {t(lang, "quantity")} {m.quantity} · ${m.unit_cost}</span>
                    <button onClick={() => removeManualItem(i)} style={{ background: "none", border: "none", color: C.red, cursor: "pointer" }}>✕</button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div style={{ display: "flex", gap: 8, marginTop: 16 }}>
            <Btn onClick={submit} disabled={saving}>{saving ? t(lang, "saving") : t(lang, "create")}</Btn>
            <Btn variant="secondary" onClick={() => setShowForm(false)}>{t(lang, "cancel")}</Btn>
          </div>
        </div>
      )}

      {loading ? <Spinner lang={lang} /> : pos.length === 0 ? (
        <div style={{ textAlign: "center", padding: 40, color: C.muted, fontSize: 13 }}>{t(lang, "noPOsYet")}</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {pos.map(p => (
            <div key={p.id} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 18 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 10 }}>
                <div>
                  <div style={{ fontSize: 14, color: C.text, fontWeight: 700 }}>{p.vendor} {p.po_number ? `(${p.po_number})` : ""}</div>
                  <div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{p.order_date ? fmtDate(p.order_date) : "—"} · {t(lang, "totalPOValue")}: ${poTotal(p.id).toFixed(2)}</div>
                  {p.notes && <div style={{ fontSize: 12, color: C.subtle, marginTop: 6 }}>{p.notes}</div>}
                </div>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <select value={p.status} onChange={e => updateStatus(p.id, e.target.value)} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "6px 10px", color: C.text, fontSize: 12 }}>
                    <option value="Requested">{t(lang, "poRequested")}</option>
                    <option value="Issued">{t(lang, "poIssued")}</option>
                    <option value="Received">{t(lang, "poReceived")}</option>
                  </select>
                  {isAdmin && <Btn small variant="danger" onClick={() => deletePO(p.id)}>{t(lang, "del")}</Btn>}
                </div>
              </div>
              <div style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${C.border}` }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: C.text, marginBottom: 8 }}>{t(lang, "poLineItems")} ({itemsFor(p.id).length})</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  {itemsFor(p.id).map(i => (
                    <div key={i.id} style={{ fontSize: 12, color: C.subtle, display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 6, background: C.surface, borderRadius: 6, padding: "6px 10px" }}>
                      <span>{i.part_name} {i.part_number ? `(${i.part_number})` : ""} — {i.asset_name || i.model || "—"} {i.spare_part_id && <span style={{ color: C.accent }}>· {t(lang, "linkedFromRequest")}</span>}</span>
                      <span>{i.quantity} × ${i.unit_cost || 0} = ${(i.total_cost || 0).toFixed(2)}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const CustomFieldsEditor = ({ value, onChange, lang }) => {
  const fields = value && typeof value === "object" ? value : {};
  const rows = Object.entries(fields);
  const updateRow = (i, k, v) => {
    const next = Object.fromEntries(rows);
    const keys = Object.keys(next);
    const oldKey = keys[i];
    if (k !== undefined && k !== oldKey) { delete next[oldKey]; next[k] = v !== undefined ? v : fields[oldKey]; }
    else if (v !== undefined) { next[oldKey] = v; }
    onChange(next);
  };
  const removeRow = (i) => { const next = Object.fromEntries(rows); delete next[Object.keys(next)[i]]; onChange(next); };
  const addRow = () => onChange({ ...fields, "": "" });
  return (
    <div>
      <div style={{ fontSize: 11, color: C.muted, marginBottom: 6, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t(lang,"customFields")}</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {rows.map(([k,v],i) => (
          <div key={i} style={{ display: "flex", gap: 8 }}>
            <input value={k} onChange={e => updateRow(i, e.target.value, undefined)} placeholder={t(lang,"fieldName")}
              style={{ flex: 1, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "8px 10px", color: C.text, fontSize: 13 }} />
            <input value={v} onChange={e => updateRow(i, undefined, e.target.value)} placeholder={t(lang,"fieldValue")}
              style={{ flex: 1, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "8px 10px", color: C.text, fontSize: 13 }} />
            <button onClick={() => removeRow(i)} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.red, cursor: "pointer", padding: "0 10px" }}>✕</button>
          </div>
        ))}
        <button onClick={addRow} style={{ background: "none", border: `1px dashed ${C.border}`, borderRadius: 6, padding: "6px 10px", color: C.accent, cursor: "pointer", fontSize: 12, alignSelf: "flex-start" }}>+ {t(lang,"addField")}</button>
      </div>
    </div>
  );
};

function AssetEditModal({ data, onSave, onClose, lang, mheModels, sites, error }) {
  const [form, setForm] = useState({ ...data, custom_fields: data.custom_fields || {} });
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));
  const brands = [...new Set(mheModels.map(m => m.brand).filter(Boolean))];
  const modelsForBrand = form.brand ? mheModels.filter(m => m.brand === form.brand) : mheModels;

  const handleModelSelect = (modelName) => {
    f("model")(modelName);
    const found = mheModels.find(m => m.model === modelName);
    if (found) {
      setForm(p => ({
        ...p,
        model: modelName,
        brand: found.brand || p.brand || "",
        category: p.category || found.subcategory || found.category || "",
        subcategory: p.subcategory || found.subcategory || "",
        technical_specs: found.technical_specs || p.technical_specs || "",
      }));
    }
  };

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000aa", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }}>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, padding: 24, width: "100%", maxWidth: 620, maxHeight: "90vh", overflowY: "auto" }}>
        <div style={{ fontSize: 15, fontWeight: 700, color: C.accent, marginBottom: 20, textTransform: "uppercase" }}>{t(lang,"edit")} — {data.name}</div>
        {error && <div style={{ background: C.red+"22", border: `1px solid ${C.red}44`, borderRadius: 8, padding: "10px 16px", marginBottom: 16, fontSize: 13, color: C.red }}>{error}</div>}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
          <Input label={t(lang,"assetName")} value={form.name||""} onChange={f("name")} />
          <Input label={t(lang,"assetCode")} value={form.asset_code||""} onChange={f("asset_code")} />
          <Input label={t(lang,"category")} value={form.category||""} onChange={f("category")} />
          <div>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t(lang,"subcategory")}</div>
            <input list="subcats-edit" value={form.subcategory||""} onChange={e => f("subcategory")(e.target.value)}
              placeholder="e.g. Reach Truck"
              style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px", color: C.text, fontSize: 14, boxSizing: "border-box" }} />
            <datalist id="subcats-edit">
              {(CATEGORY_SUBCATEGORIES[form.category] || []).map(s => <option key={s} value={s} />)}
            </datalist>
          </div>
          <Sel label={t(lang,"site")} value={form.location||""} onChange={f("location")} options={sites} />
          <Input label={t(lang,"owner")} value={form.owner||""} onChange={f("owner")} />
          <div>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t(lang,"brand")}</div>
            <input list="brands-edit" value={form.brand||""} onChange={e => f("brand")(e.target.value)}
              placeholder="e.g. Jungheinrich"
              style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px", color: C.text, fontSize: 14, boxSizing: "border-box" }} />
            <datalist id="brands-edit">
              {brands.map(b => <option key={b} value={b} />)}
            </datalist>
          </div>
          <div>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t(lang,"model")}</div>
            <input list="mhe-models-edit" value={form.model||""} onChange={e => handleModelSelect(e.target.value)}
              placeholder="e.g. ETV 216"
              style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px", color: C.text, fontSize: 14, boxSizing: "border-box" }} />
            <datalist id="mhe-models-edit">
              {modelsForBrand.map(m => <option key={m.model} value={m.model} />)}
            </datalist>
          </div>
          <Input label={t(lang,"serialNumber")} value={form.serial_number||""} onChange={f("serial_number")} />
          <Input label={t(lang,"manufactureDate")} value={form.manufacture_date||""} onChange={f("manufacture_date")} type="date" />
          <Input label={t(lang,"estValue")} value={form.value||""} onChange={f("value")} />
          <Sel label={t(lang,"status")} value={form.status||"Operational"} onChange={f("status")} options={["Operational","Under Maintenance","Degraded"]} />
          <Input label={t(lang,"pmFrequency")} value={form.pm_frequency||""} onChange={f("pm_frequency")} />
          <Input label={t(lang,"nextServiceDate")} value={form.next_service||""} onChange={f("next_service")} type="date" />
          <Input label={t(lang,"pmTask")} value={form.pm_task||""} onChange={f("pm_task")} />
          <Input label={t(lang,"invoiceNumber")} value={form.invoice_number||""} onChange={f("invoice_number")} />
          <Input label={t(lang,"poNumber")} value={form.po_number||""} onChange={f("po_number")} />
          <Input label={t(lang,"purchaseDate")} value={form.purchase_date||""} onChange={f("purchase_date")} type="date" />
        </div>
        <div style={{ marginTop: 12 }}>
          <Textarea label={t(lang,"technicalSpecs")} value={form.technical_specs||""} onChange={f("technical_specs")} placeholder="Engine specs, capacity, dimensions..." />
        </div>
        <div style={{ marginTop: 16 }}>
          <CustomFieldsEditor value={form.custom_fields} onChange={f("custom_fields")} lang={lang} />
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 20 }}>
          <Btn onClick={() => onSave(form)}>{t(lang,"save")}</Btn>
          <Btn variant="secondary" onClick={onClose}>{t(lang,"cancel")}</Btn>
        </div>
      </div>
    </div>
  );
}
function Assets({ assets, setAssets, loading, onAdd, isAdmin, isSupervisor, isMaintenance, isEngineer, vendors, lang, userRole, sites }) {
  const [showForm, setShowForm] = useState(false); const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null); const [editItem, setEditItem] = useState(null);
  const [deleteItem, setDeleteItem] = useState(null); const [selectedAsset, setSelectedAsset] = useState(null);
  const [docsAsset, setDocsAsset] = useState(null); const [insuranceAsset, setInsuranceAsset] = useState(null);
  const [printingHistoryId, setPrintingHistoryId] = useState(null);
  const [showImport, setShowImport] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState(null);
  const [importSummary, setImportSummary] = useState(null);
  const [siteFilter, setSiteFilter] = useState("All"); const [catFilter, setCatFilter] = useState("All"); const [subcatFilter, setSubcatFilter] = useState("All"); const [ownerFilter, setOwnerFilter] = useState("All"); const [modelFilter, setModelFilter] = useState("All"); const [search, setSearch] = useState("");
  const [mheModels, setMheModels] = useState([]);
  useEffect(() => {
    supabase.from("mhe_models").select("brand, model, category, subcategory, technical_specs").order("brand").order("model")
      .then(({ data, error }) => {
        if (error) console.error("mhe_models load error:", error);
        setMheModels(data || []);
      });
  }, []);

  const handleModelSelect = (modelName) => {
    f("model")(modelName);
    const found = mheModels.find(m => m.model === modelName);
    if (found) {
      if (!form.category) f("category")(found.subcategory || found.category || "");
      if (!form.subcategory) f("subcategory")(found.subcategory || "");
      f("brand")(found.brand || "");
      f("technical_specs")(found.technical_specs || "");
    }
  };
  const [form, setForm] = useState({ name: "", asset_code: "", category: "", subcategory: "", location: "— Select Site —", value: "", owner: "", brand: "", model: "", serial_number: "", manufacture_date: "", technical_specs: "", next_service: "", pm_frequency: "1", pm_task: "", invoice_number: "", po_number: "", purchase_date: "" });
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));
  const categories = ["All",...new Set(assets.map(a => a.category).filter(Boolean))];
  const subcategories = ["All",...new Set(assets.map(a => a.subcategory).filter(Boolean))];
  const owners = ["All",...new Set(assets.map(a => a.owner).filter(Boolean))];
const modelOptions = ["All",...new Set(assets.map(a => a.model).filter(Boolean))];
const filtered = assets.filter(a =>
  (siteFilter==="All"||a.location===siteFilter) &&
  (catFilter==="All"||a.category===catFilter) &&
  (subcatFilter==="All"||a.subcategory===subcatFilter) &&
  (ownerFilter==="All"||a.owner===ownerFilter) &&
  (modelFilter==="All"||a.model===modelFilter) &&
  (!search||a.name.toLowerCase().includes(search.toLowerCase())||(a.asset_code||"").toLowerCase().includes(search.toLowerCase()))
);

  const submit = async () => {
    if (!form.name) { setError(t(lang,"assetName")); return; }
    if (form.location==="— Select Site —") { setError(t(lang,"site")); return; }
    if (form.serial_number && assets.some(a => a.serial_number === form.serial_number)) { setError(t(lang,"duplicateSerialNumber")); return; }
    if (form.asset_code && assets.some(a => a.asset_code === form.asset_code)) { setError(t(lang,"duplicateAssetCode")); return; }
    setSaving(true); setError(null);
    const record = { id: uid("AST"), name: form.name, asset_code: form.asset_code||null, category: form.category, subcategory: form.subcategory||null, location: form.location, value: form.value, owner: form.owner||null, brand: form.brand||null, model: form.model||null, serial_number: form.serial_number||null, manufacture_date: form.manufacture_date||null, technical_specs: form.technical_specs||null, status: "Operational", last_service: TODAY, next_service: form.next_service||null, pm_frequency: parseInt(form.pm_frequency)||1, pm_task: form.pm_task||"Scheduled Maintenance", last_pm_date: null, invoice_number: form.invoice_number||null, po_number: form.po_number||null, purchase_date: form.purchase_date||null };
    const { error: err } = await supabase.from("assets").insert([record]);
    if (err) { setError(assetDbErrorMessage(err, lang)); } else { onAdd(record); logAudit({ entityType: "asset", entityId: record.id, entityLabel: record.name, action: "created", performedBy: userRole?.name, performedByRole: userRole?.role, details: `${record.category||"—"} · ${record.location}`, site: record.location }); setForm({ name: "", asset_code: "", category: "", subcategory: "", location: "— Select Site —", value: "", owner: "", brand: "", model: "", serial_number: "", manufacture_date: "", technical_specs: "", next_service: "", pm_frequency: "1", pm_task: "", invoice_number: "", po_number: "", purchase_date: "" }); setShowForm(false); }
    setSaving(false);
  };

  const generateQR = async (asset) => {
    const url = `https://wali-835.github.io/facility-command/?asset=${asset.id}`;
    const canvas = document.createElement("canvas");
    await QRCode.toCanvas(canvas, url, { width: 300, margin: 2, color: { dark: "#000000", light: "#ffffff" } });
    const win = window.open("", "_blank");
    win.document.write(`<html><head><title>QR - ${asset.asset_code || asset.name}</title></head><body style="font-family:Arial;text-align:center;padding:40px;background:white;"><div style="border:2px solid #f97316;border-radius:12px;padding:30px;max-width:400px;margin:0 auto;"><div style="font-size:14px;color:#666;margin-bottom:8px;text-transform:uppercase;letter-spacing:2px;">EPx Logistics — Facility Command</div>${asset.asset_code ? `<div style="font-size:30px;font-weight:bold;color:#0d0f12;margin-bottom:4px;letter-spacing:1px;">${asset.asset_code}</div><div style="font-size:14px;color:#666;margin-bottom:4px;">${asset.name}</div>` : `<div style="font-size:22px;font-weight:bold;color:#0d0f12;margin-bottom:4px;">${asset.name}</div>`}<div style="font-size:14px;color:#666;margin-bottom:20px;">${asset.category}${asset.subcategory ? ` · ${asset.subcategory}` : ""} · ${asset.location}</div><img src="${canvas.toDataURL()}" style="width:250px;height:250px;" /><div style="font-size:12px;color:#999;margin-top:16px;">${t(lang,"qrScanToReport")}</div><div style="font-size:10px;color:#ccc;margin-top:8px;">${asset.id}</div></div><button onclick="window.print()" style="margin-top:20px;background:#f97316;color:white;border:none;padding:12px 24px;border-radius:8px;font-size:14px;cursor:pointer;">🖨️ Print</button></body></html>`);
    win.document.close();
  };

  const updateStatus = async (id,val) => {
    const target = assets.find(a => a.id===id);
    await supabase.from("assets").update({ status: val }).eq("id",id);
    setAssets(prev => prev.map(a => a.id===id?{...a,status:val}:a));
    if (target && target.status!==val) logAudit({ entityType: "asset", entityId: id, entityLabel: target.name, action: "status_changed", performedBy: userRole?.name, performedByRole: userRole?.role, details: `Status: ${target.status} → ${val}`, site: target.location });
  };

  const printAssetHistory = async (asset) => {
    setPrintingHistoryId(asset.id);
    const [logsRes, brkRes, issRes, chkRes, woRes] = await Promise.all([
      supabase.from("maintenance_logs").select("*").eq("asset_id", asset.id).order("start_date", { ascending: false }),
      supabase.from("breakdown_reports").select("*").eq("asset_id", asset.id).order("reported_at", { ascending: false }),
      supabase.from("issue_reports").select("*").eq("asset_id", asset.id).order("reported_at", { ascending: false }),
      supabase.from("checklist_executions").select("*").eq("asset_id", asset.id).order("execution_date", { ascending: false }),
      supabase.from("work_orders").select("*").eq("asset_id", asset.id).order("start_date", { ascending: false }),
    ]);
    applyPlugin(jsPDF);
    const doc = new jsPDF();
    doc.setFillColor(249,115,22); doc.rect(0,0,220,28,"F"); doc.setTextColor(255,255,255); doc.setFontSize(18); doc.setFont("helvetica","bold"); doc.text("FACILITY COMMAND",14,12); doc.setFontSize(10); doc.setFont("helvetica","normal"); doc.text(`${t(lang,"equipmentHistory")} — ${asset.name}`,14,20); doc.text(`Generated: ${new Date().toLocaleString("en-GB")}`,14,26);
    doc.setTextColor(0,0,0); doc.setFontSize(12); doc.setFont("helvetica","bold"); doc.text(t(lang,"assetDetails")||"Asset Details",14,38);
    doc.autoTable({ startY: 42, head: [[t(lang,"field"),t(lang,"details")]], body: [
      [t(lang,"assetCode"), asset.asset_code||"—"],
      [t(lang,"category"), `${asset.category||"—"}${asset.subcategory?` / ${asset.subcategory}`:""}`],
      [t(lang,"site"), asset.location||"—"],
      [t(lang,"status"), asset.status||"—"],
      [t(lang,"brand"), asset.brand||"—"],
      [t(lang,"model"), asset.model||"—"],
      [t(lang,"serialNumber"), asset.serial_number||"—"],
      [t(lang,"pmEvery"), asset.pm_frequency?`${asset.pm_frequency} mo.`:"—"],
      [t(lang,"lastPM"), asset.last_pm_date?fmtDate(asset.last_pm_date):t(lang,"never")],
    ], headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 }, styles: { fontSize: 9 } });

    doc.addPage(); doc.setFontSize(13); doc.setFont("helvetica","bold"); doc.text(`${t(lang,"maintenanceLogs")} (${(logsRes.data||[]).length})`,14,20);
    doc.autoTable({ startY: 24, head: [[t(lang,"date"),t(lang,"logType")||"Type",t(lang,"title"),t(lang,"performedBy"),t(lang,"status"),t(lang,"cost")||"Cost"]], body: (logsRes.data||[]).map(l => [l.start_date?fmtDate(l.start_date):"—", l.log_type||"—", l.title||"—", l.performed_by||"—", l.status||"—", l.cost?`${l.cost}`:"—"]), headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 }, styles: { fontSize: 8 } });

    doc.addPage(); doc.setFontSize(13); doc.setFont("helvetica","bold"); doc.text(`${t(lang,"breakdowns")} (${(brkRes.data||[]).length})`,14,20);
    doc.autoTable({ startY: 24, head: [[t(lang,"date"),t(lang,"severity"),t(lang,"status"),t(lang,"reportedBy"),t(lang,"totalDowntime"),t(lang,"issue")]], body: (brkRes.data||[]).map(b => [fmtDateTime(b.reported_at), b.severity||"—", b.status||"—", b.reported_by||"—", b.downtime_hours!=null?`${b.downtime_hours}h`:"—", b.description||"—"]), headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 }, styles: { fontSize: 8 } });

    doc.addPage(); doc.setFontSize(13); doc.setFont("helvetica","bold"); doc.text(`${t(lang,"issues")} (${(issRes.data||[]).length})`,14,20);
    doc.autoTable({ startY: 24, head: [[t(lang,"date"),t(lang,"severity"),t(lang,"status"),t(lang,"reportedBy"),t(lang,"issue")]], body: (issRes.data||[]).map(i => [fmtDateTime(i.reported_at), i.severity||"—", i.status||"—", i.reported_by||"—", i.description||"—"]), headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 }, styles: { fontSize: 8 } });

    doc.addPage(); doc.setFontSize(13); doc.setFont("helvetica","bold"); doc.text(`${t(lang,"checklists")} (${(chkRes.data||[]).length})`,14,20);
    doc.autoTable({ startY: 24, head: [[t(lang,"date"),t(lang,"status"),t(lang,"performedBy")]], body: (chkRes.data||[]).map(c => [fmtDateTime(c.created_at||c.execution_date), c.status||"—", c.executed_by||"—"]), headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 }, styles: { fontSize: 8 } });

    doc.addPage(); doc.setFontSize(13); doc.setFont("helvetica","bold"); doc.text(`${t(lang,"workOrders")} (${(woRes.data||[]).length})`,14,20);
    doc.autoTable({ startY: 24, head: [[t(lang,"title"),t(lang,"priority"),t(lang,"status"),t(lang,"assignee"),t(lang,"due")]], body: (woRes.data||[]).map(w => [w.title||"—", w.priority||"—", w.status||"—", w.assignee||"—", w.due?fmtDate(w.due):"—"]), headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 }, styles: { fontSize: 8 } });

    doc.save(`Equipment_History_${asset.asset_code||asset.id}_${TODAY}.pdf`);
    setPrintingHistoryId(null);
  };

  const ASSET_IMPORT_HEADERS = ["Asset Name*","Asset Code","Category","Subcategory","Site*","Brand","Model","Serial Number","Owner","Est. Value","Manufacture Date (YYYY-MM-DD)","PM Frequency (months)","PM Task","Next Service Date (YYYY-MM-DD)","Invoice Number","PO Number","Purchase Date (YYYY-MM-DD)"];

  const downloadAssetTemplate = () => {
    const wb = XLSX.utils.book_new();
    const exampleRows = [
      { "Asset Name*": "Reach Truck 01", "Asset Code": "MHE-001", "Category": "MHE", "Subcategory": "Reach Truck", "Site*": (sites||[]).find(s => s!=="— Select Site —")||"", "Brand": "Jungheinrich", "Model": "ETV 216", "Serial Number": "SN-12345", "Owner": "EPx Logistics", "Est. Value": "45000", "Manufacture Date (YYYY-MM-DD)": "2022-03-01", "PM Frequency (months)": "1", "PM Task": "Scheduled Maintenance", "Next Service Date (YYYY-MM-DD)": "2026-09-01", "Invoice Number": "", "PO Number": "", "Purchase Date (YYYY-MM-DD)": "2022-02-15" },
    ];
    const ws = XLSX.utils.json_to_sheet(exampleRows, { header: ASSET_IMPORT_HEADERS });
    XLSX.utils.book_append_sheet(wb, ws, "Assets");
    const sitesWs = XLSX.utils.aoa_to_sheet([["Valid Site names — copy exactly into the Site* column"], ...(sites||[]).filter(s => s!=="— Select Site —").map(s => [s])]);
    XLSX.utils.book_append_sheet(wb, sitesWs, "Valid Sites");
    const catWs = XLSX.utils.aoa_to_sheet([["Example categories (free text — not required to match)"], ...WO_CATEGORIES.map(c => [c])]);
    XLSX.utils.book_append_sheet(wb, catWs, "Example Categories");
    XLSX.writeFile(wb, "Asset_Import_Template.xlsx");
  };

  const parseExcelDate = (val) => {
    if (val===null || val===undefined || val==="") return null;
    if (val instanceof Date) return isNaN(val) ? null : val.toISOString().split("T")[0];
    const s = String(val).trim();
    if (!s) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const parsed = new Date(s);
    return isNaN(parsed.getTime()) ? null : parsed.toISOString().split("T")[0];
  };

  const handleAssetImport = (e) => {
    const file = e.target.files[0]; if (!file) return;
    setImporting(true); setImportError(null); setImportSummary(null);
    const reader = new FileReader();
    reader.onload = async (evt) => {
      try {
        const wb = XLSX.read(evt.target.result, { type: "binary", cellDates: true });
        const ws = wb.Sheets[wb.SheetNames[0]];
        const rows = XLSX.utils.sheet_to_json(ws, { defval: "" });
        if (rows.length === 0) { setImportError(t(lang,"importNoRows")); setImporting(false); e.target.value=""; return; }
        const validSites = new Set((sites||[]).filter(s => s!=="— Select Site —"));
        const existingCodes = new Set(assets.map(a => a.asset_code).filter(Boolean));
        const existingSerials = new Set(assets.map(a => a.serial_number).filter(Boolean));
        const records = []; const skipped = [];
        rows.forEach((r, i) => {
          const name = String(r["Asset Name*"] ?? r["Asset Name"] ?? "").trim();
          const site = String(r["Site*"] ?? r["Site"] ?? "").trim();
          const rowLabel = name || `${t(lang,"row")||"Row"} ${i+2}`;
          if (!name || !site) { skipped.push(`${rowLabel}: ${t(lang,"importMissingRequired")}`); return; }
          if (!validSites.has(site)) { skipped.push(`${rowLabel}: ${t(lang,"importUnknownSite")} "${site}"`); return; }
          const asset_code = String(r["Asset Code"] || "").trim() || null;
          const serial_number = String(r["Serial Number"] || "").trim() || null;
          if (asset_code && existingCodes.has(asset_code)) { skipped.push(`${rowLabel}: ${t(lang,"duplicateAssetCode")} (${asset_code})`); return; }
          if (serial_number && existingSerials.has(serial_number)) { skipped.push(`${rowLabel}: ${t(lang,"duplicateSerialNumber")} (${serial_number})`); return; }
          if (asset_code) existingCodes.add(asset_code);
          if (serial_number) existingSerials.add(serial_number);
          records.push({
            id: uid("AST"), name, asset_code, category: String(r["Category"]||"").trim()||null, subcategory: String(r["Subcategory"]||"").trim()||null,
            location: site, brand: String(r["Brand"]||"").trim()||null, model: String(r["Model"]||"").trim()||null, serial_number,
            owner: String(r["Owner"]||"").trim()||null, value: r["Est. Value"]!==""&&r["Est. Value"]!==undefined ? String(r["Est. Value"]).trim() : null,
            manufacture_date: parseExcelDate(r["Manufacture Date (YYYY-MM-DD)"]), status: "Operational", last_service: TODAY,
            pm_frequency: parseInt(r["PM Frequency (months)"])||1, pm_task: String(r["PM Task"]||"").trim()||"Scheduled Maintenance",
            next_service: parseExcelDate(r["Next Service Date (YYYY-MM-DD)"]), last_pm_date: null,
            invoice_number: String(r["Invoice Number"]||"").trim()||null, po_number: String(r["PO Number"]||"").trim()||null,
            purchase_date: parseExcelDate(r["Purchase Date (YYYY-MM-DD)"]),
          });
        });
        if (records.length === 0) { setImportError(t(lang,"importNoValidRows")); setImportSummary({ imported: 0, skipped }); setImporting(false); e.target.value=""; return; }
        const { error: err } = await supabase.from("assets").insert(records);
        if (err) { setImportError(err.message); setImporting(false); e.target.value=""; return; }
        setAssets(prev => [...records, ...prev]);
        setImportSummary({ imported: records.length, skipped });
      } catch (ex) {
        setImportError(t(lang,"importParseError"));
      }
      setImporting(false);
      e.target.value = "";
    };
    reader.readAsBinaryString(file);
  };

  const generateTransferForm = (asset, oldLocation, newLocation) => {
    applyPlugin(jsPDF);
    const doc = new jsPDF();
    doc.setFillColor(249,115,22); doc.rect(0,0,220,28,"F"); doc.setTextColor(255,255,255); doc.setFontSize(15); doc.setFont("helvetica","bold"); doc.text("ASSET TRANSFER / SECURITY EXIT PERMIT",14,13); doc.setFontSize(10); doc.setFont("helvetica","normal"); doc.text("EPx Logistics — Facility Command",14,21);
    doc.setTextColor(0,0,0);
    doc.autoTable({ startY: 40, head: [[t(lang,"field"),t(lang,"details")]], body: [
      [t(lang,"assetName"), asset.name],
      ["Asset ID", asset.id],
      [t(lang,"category"), asset.category||"—"],
      [t(lang,"serialNumber"), asset.serial_number||"—"],
      [t(lang,"fromSite"), oldLocation||"—"],
      [t(lang,"toSite"), newLocation||"—"],
      [t(lang,"date"), new Date().toLocaleString("en-GB")],
      [t(lang,"authorizedBy"), userRole?.name||"—"],
    ], headStyles: { fillColor: [249,115,22], textColor: 255 }, margin: { left: 14, right: 14 } });
    let y = doc.lastAutoTable.finalY + 24;
    doc.setFontSize(11);
    doc.text(`${t(lang,"securityGateSignature")}: _____________________________`, 14, y); y += 20;
    doc.text(`${t(lang,"date")}: _____________________`, 14, y);
    doc.save(`Transfer_${asset.id}_${TODAY}.pdf`);
  };

  const notifyTransfer = async (asset, oldLocation, newLocation) => {
    try {
      await fetch("https://evwsdzqgvrwbjusjmrdc.supabase.co/functions/v1/notify-transfer", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}` },
        body: JSON.stringify({ asset, oldLocation, newLocation, changedBy: userRole?.name || "—" }),
      });
    } catch (e) { console.error("Transfer email error:", e); }
  };

  const saveEdit = async (updated) => {
    if (updated.serial_number && assets.some(a => a.id !== updated.id && a.serial_number === updated.serial_number)) { setError(t(lang,"duplicateSerialNumber")); return; }
    if (updated.asset_code && assets.some(a => a.id !== updated.id && a.asset_code === updated.asset_code)) { setError(t(lang,"duplicateAssetCode")); return; }
    const { error: err } = await supabase.from("assets").update(updated).eq("id",updated.id);
    if (!err) {
      setAssets(prev => prev.map(a => a.id===updated.id?updated:a));
      if (editItem && editItem.location !== updated.location) {
        generateTransferForm(updated, editItem.location, updated.location);
        notifyTransfer(updated, editItem.location, updated.location);
      }
      setEditItem(null); setError(null);
      logAudit({ entityType: "asset", entityId: updated.id, entityLabel: updated.name, action: "updated", performedBy: userRole?.name, performedByRole: userRole?.role, details: editItem && editItem.location !== updated.location ? `Site: ${editItem.location} → ${updated.location}` : "Details edited", site: updated.location });
    } else setError(assetDbErrorMessage(err, lang));
  };
  const confirmDelete = async () => {
    await supabase.from("assets").delete().eq("id",deleteItem.id);
    setAssets(prev => prev.filter(a => a.id!==deleteItem.id));
    logAudit({ entityType: "asset", entityId: deleteItem.id, entityLabel: deleteItem.name, action: "deleted", performedBy: userRole?.name, performedByRole: userRole?.role, site: deleteItem.location });
    setDeleteItem(null);
  };

  return (
    <div>
      {editItem && <AssetEditModal lang={lang} data={editItem} mheModels={mheModels} sites={sites} error={error} onSave={saveEdit} onClose={() => { setEditItem(null); setError(null); }} />}
      {deleteItem && <ConfirmDel lang={lang} name={deleteItem.name} onConfirm={confirmDelete} onClose={() => setDeleteItem(null)} />}
      {selectedAsset && <MaintenanceModal asset={selectedAsset} lang={lang} onClose={() => setSelectedAsset(null)} isAdmin={isAdmin} isSupervisor={isSupervisor} isMaintenance={isMaintenance} isEngineer={isEngineer} vendors={vendors} userRole={userRole} />}
      {docsAsset && <AssetDocumentsModal asset={docsAsset} lang={lang} userRole={userRole} isAdmin={isAdmin} onClose={() => setDocsAsset(null)} />}
      {insuranceAsset && <InsurancePoliciesModal asset={insuranceAsset} lang={lang} isAdmin={isAdmin} onClose={() => setInsuranceAsset(null)} />}
      <ErrBanner msg={error} onDismiss={() => setError(null)} />
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginBottom: 18 }}>
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder={t(lang,"searchAssets")} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 12px", color: C.text, fontSize: 13, flex: "1 1 180px" }} />
        <select value={siteFilter} onChange={e => setSiteFilter(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", color: C.text, fontSize: 12 }}>
          <option>{t(lang,"all")}</option>{sites.filter(s => s!=="— Select Site —").map(s => <option key={s}>{s}</option>)}
        </select>
       <select value={catFilter} onChange={e => setCatFilter(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", color: C.text, fontSize: 12 }}>
          {categories.map(c => <option key={c}>{c}</option>)}
        </select>
        <select value={subcatFilter} onChange={e => setSubcatFilter(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", color: C.text, fontSize: 12 }}>
          {subcategories.map(s => <option key={s}>{s}</option>)}
        </select>
        <select value={ownerFilter} onChange={e => setOwnerFilter(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", color: C.text, fontSize: 12 }}>
          {owners.map(o => <option key={o}>{o}</option>)}
        </select>
        <select value={modelFilter} onChange={e => setModelFilter(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", color: C.text, fontSize: 12 }}>
          {modelOptions.map(m => <option key={m}>{m}</option>)}
        </select>
        {isAdmin && <Btn onClick={() => setShowForm(v => !v)}>{t(lang,"addAsset")}</Btn>}
        {isAdmin && <Btn variant="secondary" onClick={() => setShowImport(v => !v)}>📥 {t(lang,"importFromExcel")}</Btn>}
      </div>
      {showForm && isAdmin && (
        <div style={{ background: C.card, border: `1px solid ${C.accent}44`, borderRadius: 10, padding: 20, marginBottom: 18 }}>
          <div style={{ color: C.accent, fontWeight: 700, marginBottom: 14, fontSize: 13, textTransform: "uppercase" }}>{t(lang,"registerNewAsset")}</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
            <Input label={t(lang,"assetName")} value={form.name} onChange={f("name")} />
            <Input label={t(lang,"assetCode")} value={form.asset_code} onChange={f("asset_code")} />
            <Input label={t(lang,"category")} value={form.category} onChange={f("category")} />
            <div>
              <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t(lang,"subcategory")}</div>
              <input list="subcats-new" value={form.subcategory} onChange={e => f("subcategory")(e.target.value)}
                placeholder="e.g. Reach Truck"
                style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px", color: C.text, fontSize: 14, boxSizing: "border-box" }} />
              <datalist id="subcats-new">
                {(CATEGORY_SUBCATEGORIES[form.category] || []).map(s => <option key={s} value={s} />)}
              </datalist>
            </div>
            <Sel label={t(lang,"site")} value={form.location} onChange={f("location")} options={sites} />
            <Input label={t(lang,"owner")} value={form.owner} onChange={f("owner")} placeholder="e.g. EPx Logistics" />
            <div>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t(lang,"brand")}</div>
            <input list="brands-list" value={form.brand} onChange={e => f("brand")(e.target.value)}
              placeholder="e.g. Jungheinrich"
              style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px", color: C.text, fontSize: 14, boxSizing: "border-box" }} />
            <datalist id="brands-list">
              {[...new Set(mheModels.map(m => m.brand).filter(Boolean))].map(b => <option key={b} value={b} />)}
            </datalist>
          </div>
          <div>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t(lang,"model")}</div>
            <input list="mhe-models-list" value={form.model} onChange={e => handleModelSelect(e.target.value)}
              placeholder="e.g. ETV 216"
              style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px", color: C.text, fontSize: 14, boxSizing: "border-box" }} />
            <datalist id="mhe-models-list">
              {(form.brand ? mheModels.filter(m => m.brand === form.brand) : mheModels).map(m => <option key={m.model} value={m.model} />)}
            </datalist>
          </div>
            <Input label={t(lang,"serialNumber")} value={form.serial_number} onChange={f("serial_number")} />
            <Input label={t(lang,"manufactureDate")} value={form.manufacture_date} onChange={f("manufacture_date")} type="date" />
            <Input label={t(lang,"estValue")} value={form.value} onChange={f("value")} />
            <Input label={t(lang,"nextServiceDate")} value={form.next_service} onChange={f("next_service")} type="date" />
            <Sel label={t(lang,"pmFrequency")} value={form.pm_frequency} onChange={f("pm_frequency")} options={["1","2","3","6","12"]} />
            <Input label={t(lang,"pmTask")} value={form.pm_task} onChange={f("pm_task")} />
            <Input label={t(lang,"invoiceNumber")} value={form.invoice_number} onChange={f("invoice_number")} />
            <Input label={t(lang,"poNumber")} value={form.po_number} onChange={f("po_number")} />
            <Input label={t(lang,"purchaseDate")} value={form.purchase_date} onChange={f("purchase_date")} type="date" />
          </div>
          <div style={{ marginTop: 12 }}>
            <Textarea label={t(lang,"technicalSpecs")} value={form.technical_specs} onChange={f("technical_specs")} placeholder="Engine specs, capacity, dimensions..." />
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
            <Btn onClick={submit} disabled={saving}>{saving?t(lang,"saving"):t(lang,"register")}</Btn>
            <Btn variant="secondary" onClick={() => setShowForm(false)}>{t(lang,"cancel")}</Btn>
          </div>
        </div>
      )}
      {showImport && isAdmin && (
        <div style={{ background: C.card, border: `1px solid ${C.accent}44`, borderRadius: 10, padding: 20, marginBottom: 18 }}>
          <div style={{ color: C.accent, fontWeight: 700, marginBottom: 10, fontSize: 13, textTransform: "uppercase" }}>📥 {t(lang,"importFromExcel")}</div>
          <div style={{ fontSize: 12, color: C.muted, marginBottom: 14 }}>{t(lang,"importAssetsHint")}</div>
          <ErrBanner msg={importError} onDismiss={() => setImportError(null)} />
          {importSummary && (
            <div style={{ background: importSummary.imported>0?C.green+"11":C.yellow+"11", border: `1px solid ${importSummary.imported>0?C.green:C.yellow}44`, borderRadius: 8, padding: 12, marginBottom: 14, fontSize: 12 }}>
              <div style={{ color: importSummary.imported>0?C.green:C.yellow, fontWeight: 700 }}>{t(lang,"importedCount").replace("{n}", importSummary.imported)}</div>
              {importSummary.skipped.length>0 && (
                <div style={{ marginTop: 8, color: C.muted, maxHeight: 140, overflowY: "auto" }}>
                  {importSummary.skipped.map((s,i) => <div key={i}>⚠️ {s}</div>)}
                </div>
              )}
            </div>
          )}
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
            <Btn variant="secondary" onClick={downloadAssetTemplate}>📄 {t(lang,"downloadTemplate")}</Btn>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, background: C.accent, color: "#fff", borderRadius: 6, padding: "7px 14px", fontSize: 13, fontWeight: 700, cursor: importing?"not-allowed":"pointer", opacity: importing?0.6:1 }}>
              {importing ? `⏳ ${t(lang,"importing")}` : `📤 ${t(lang,"uploadFile")}`}
              <input type="file" accept=".xlsx,.xls" onChange={handleAssetImport} disabled={importing} style={{ display: "none" }} />
            </label>
          </div>
        </div>
      )}
      {loading ? <Spinner lang={lang} /> : (
        <div>
          <div style={{ fontSize: 12, color: C.muted, marginBottom: 12 }}>{filtered.length} {t(lang,"assetsShown")}</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))", gap: 14 }}>
            {filtered.map(a => (
              <div key={a.id} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 18, borderTop: `3px solid ${statusColor(a.status)}` }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 10 }}>
                  <div style={{ flex: 1, marginRight: 8 }}>
                    <div style={{ fontSize: 14, fontWeight: 700, color: C.text, lineHeight: 1.3 }}>{a.name}</div>
                    {a.asset_code && <div style={{ fontSize: 11, color: C.accent, fontWeight: 700, fontFamily: "monospace", marginTop: 2 }}>{a.asset_code}</div>}
                    <div style={{ fontSize: 11, color: C.muted, marginTop: 2 }}>{a.category}{a.subcategory?` · ${a.subcategory}`:""}</div>
                  </div>
                  {isSupervisor ? <StatusSel value={a.status} options={["Operational","Under Maintenance","Degraded"]} onChange={val => updateStatus(a.id,val)} /> : <Badge label={a.status} color={statusColor(a.status)} />}
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, fontSize: 12, marginBottom: 14 }}>
                  {[[t(lang,"assetCode"),a.asset_code||"—"],[t(lang,"subcategory"),a.subcategory||"—"],[t(lang,"site"),a.location],[t(lang,"owner"),a.owner||"—"],[t(lang,"brand"),a.brand||"—"],[t(lang,"model"),a.model||"—"],[t(lang,"serialNumber"),a.serial_number||"—"],[t(lang,"value"),a.value||"—"],[t(lang,"pmEvery"),a.pm_frequency?`${a.pm_frequency} mo.`:"—"],[t(lang,"lastPM"),a.last_pm_date?fmtDate(a.last_pm_date):t(lang,"never")],[t(lang,"manufactureDate"),a.manufacture_date?fmtDate(a.manufacture_date):"—"],[t(lang,"invoiceNumber"),a.invoice_number||"—"],[t(lang,"poNumber"),a.po_number||"—"],[t(lang,"purchaseDate"),a.purchase_date?fmtDate(a.purchase_date):"—"]].map(([lbl,val]) => (
                    <div key={lbl}><div style={{ color: C.muted, fontSize: 10, textTransform: "uppercase" }}>{lbl}</div><div style={{ color: C.subtle, marginTop: 2 }}>{val||"—"}</div></div>
                  ))}
                </div>
                {a.technical_specs && (
                  <div style={{ fontSize: 11, color: C.muted, marginBottom: 10, padding: "8px 10px", background: C.surface, borderRadius: 6, lineHeight: 1.5 }}>
                    <span style={{ color: C.subtle, fontWeight: 600 }}>{t(lang,"technicalSpecs")}: </span>{a.technical_specs}
                  </div>
                )}
                {a.custom_fields && Object.keys(a.custom_fields).length > 0 && (
                  <div style={{ fontSize: 11, color: C.muted, marginBottom: 10, padding: "8px 10px", background: C.surface, borderRadius: 6, lineHeight: 1.6 }}>
                    {Object.entries(a.custom_fields).filter(([k]) => k).map(([k,v]) => (
                      <div key={k}><span style={{ color: C.subtle, fontWeight: 600 }}>{k}: </span>{v}</div>
                    ))}
                  </div>
                )}
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button onClick={() => setSelectedAsset(a)} style={{ flex: 1, background: C.blue+"22", color: C.blue, border: `1px solid ${C.blue}44`, borderRadius: 6, padding: "7px 10px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>{t(lang,"logChecklist")}</button>
                  {isSupervisor && <button onClick={() => generateQR(a)} style={{ background: C.purple+"22", color: "#a855f7", border: `1px solid #a855f744`, borderRadius: 6, padding: "7px 10px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>{t(lang,"qrCode")}</button>}
                  {isMaintenance && <button onClick={() => setDocsAsset(a)} style={{ background: C.green+"22", color: C.green, border: `1px solid ${C.green}44`, borderRadius: 6, padding: "7px 10px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>📄 {t(lang,"documents")}</button>}
                  {isMaintenance && <button onClick={() => printAssetHistory(a)} disabled={printingHistoryId===a.id} style={{ background: C.blue+"22", color: C.blue, border: `1px solid ${C.blue}44`, borderRadius: 6, padding: "7px 10px", fontSize: 12, fontWeight: 700, cursor: printingHistoryId===a.id?"default":"pointer", opacity: printingHistoryId===a.id?0.6:1 }}>🖨️ {t(lang,"equipmentHistory")}</button>}
                  {isEngineer && <button onClick={() => setInsuranceAsset(a)} style={{ background: C.red+"22", color: C.red, border: `1px solid ${C.red}44`, borderRadius: 6, padding: "7px 10px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>🛡️ {t(lang,"insurance")}</button>}
                  {isAdmin && <><Btn small onClick={() => setEditItem(a)} color={C.accent}>{t(lang,"edit")}</Btn><Btn small variant="danger" onClick={() => setDeleteItem(a)}>{t(lang,"del")}</Btn></>}
                </div>
              </div>
            ))}
            {filtered.length===0 && <div style={{ color: C.muted, fontSize: 13, padding: 32 }}>{t(lang,"noAssetsFound")}</div>}
          </div>
        </div>
      )}
    </div>
  );
}

function VendorWorkOrdersModal({ vendor, onClose, lang }) {
  const [wos, setWos] = useState([]); const [loading, setLoading] = useState(true); const [filter, setFilter] = useState("All");
  useEffect(() => { supabase.from("work_orders").select("*").eq("vendor", vendor.name).then(({ data }) => { setWos(data||[]); setLoading(false); }); }, [vendor.name]);
  const filtered = filter==="All" ? wos : wos.filter(w => w.status===filter);
  const open = wos.filter(w => w.status!=="Completed").length;
  const completed = wos.filter(w => w.status==="Completed").length;
  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 1000, padding: 16, overflowY: "auto" }}>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, width: "100%", maxWidth: 820, marginTop: 20, marginBottom: 20 }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
          <div><div style={{ fontSize: 17, fontWeight: 700, color: C.text }}>{vendor.name}</div><div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{vendor.specialty}</div></div>
          <button onClick={onClose} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 18, padding: "2px 10px" }}>✕</button>
        </div>
        <div style={{ padding: "14px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", gap: 12, flexWrap: "wrap" }}>
          {[["📋",wos.length,t(lang,"totalWorkOrders"),C.blue],["🔓",open,t(lang,"open"),C.accent],["✅",completed,t(lang,"completed"),C.green]].map(([icon,val,label,color]) => (
            <div key={label} style={{ background: C.surface, borderRadius: 8, padding: "10px 16px", flex: "1 1 100px", borderLeft: `3px solid ${color}` }}>
              <div style={{ fontSize: 16 }}>{icon}</div><div style={{ fontSize: 22, fontWeight: 800, color: C.text, fontFamily: "monospace" }}>{val}</div><div style={{ fontSize: 11, color: C.muted }}>{label}</div>
            </div>
          ))}
        </div>
        <div style={{ padding: 24 }}>
          <div style={{ display: "flex", gap: 6, marginBottom: 18, flexWrap: "wrap" }}>
            {["All","Open","In Progress","Pending","Completed"].map(s => <button key={s} onClick={() => setFilter(s)} style={{ background: filter===s?C.accent:C.surface, color: filter===s?"#fff":C.muted, border: `1px solid ${filter===s?C.accent:C.border}`, borderRadius: 6, padding: "6px 12px", fontSize: 12, cursor: "pointer", fontWeight: 600 }}>{s}</button>)}
          </div>
          {loading ? <Spinner lang={lang} /> : filtered.length===0 ? <div style={{ textAlign: "center", padding: 40, color: C.muted, fontSize: 13 }}>{t(lang,"noWorkOrdersFound")}</div> : (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 500 }}>
                <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
                  {[t(lang,"title"),t(lang,"asset"),t(lang,"priority"),t(lang,"status"),t(lang,"start"),t(lang,"due")].map(h => <th key={h} style={{ textAlign: "left", padding: "8px 12px", fontSize: 11, color: C.muted, textTransform: "uppercase", fontWeight: 600 }}>{h}</th>)}
                </tr></thead>
                <tbody>
                  {filtered.map((wo,i) => (
                    <tr key={wo.id} style={{ borderBottom: `1px solid ${C.border}22`, background: i%2===0?"transparent":C.surface+"44" }}>
                      <td style={{ padding: "10px 12px", fontSize: 13, color: C.text, fontWeight: 600 }}>{wo.title}</td>
                      <td style={{ padding: "10px 12px", fontSize: 12, color: C.subtle }}>{wo.asset}</td>
                      <td style={{ padding: "10px 12px" }}><Badge label={wo.priority} color={priorityColor(wo.priority)} /></td>
                      <td style={{ padding: "10px 12px" }}><Badge label={wo.status} color={statusColor(wo.status)} /></td>
                      <td style={{ padding: "10px 12px", fontSize: 12, color: C.subtle }}>{wo.start_date||"—"}</td>
                      <td style={{ padding: "10px 12px", fontSize: 12, color: wo.due&&wo.due<=TODAY&&wo.status!=="Completed"?C.red:C.subtle }}>{wo.due||"—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Vendors({ vendors, setVendors, loading, onAdd, isAdmin, lang }) {
  const [showForm, setShowForm] = useState(false); const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null); const [editItem, setEditItem] = useState(null); const [deleteItem, setDeleteItem] = useState(null); const [selectedVendor, setSelectedVendor] = useState(null);
  const [form, setForm] = useState({ name: "", specialty: "", contact: "", phone: "", email: "" });
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));
  const submit = async () => {
    if (!form.name) { setError(t(lang,"companyName")); return; }
    setSaving(true); setError(null);
    const record = { id: uid("VND"), ...form, status: "Active", rating: 0, open_orders: 0 };
    const { error: err } = await supabase.from("vendors").insert([record]);
    if (err) { setError(err.message); } else { onAdd(record); setForm({ name: "", specialty: "", contact: "", phone: "", email: "" }); setShowForm(false); }
    setSaving(false);
  };
  const saveEdit = async (updated) => { const { error: err } = await supabase.from("vendors").update(updated).eq("id",updated.id); if (!err) { setVendors(prev => prev.map(v => v.id===updated.id?updated:v)); setEditItem(null); } else setError(err.message); };
  const confirmDelete = async () => { await supabase.from("vendors").delete().eq("id",deleteItem.id); setVendors(prev => prev.filter(v => v.id!==deleteItem.id)); setDeleteItem(null); };
  const Stars = ({ rating }) => <div style={{ display: "flex", gap: 2 }}>{[1,2,3,4,5].map(i => <span key={i} style={{ color: i<=Math.floor(rating)?C.yellow:C.border, fontSize: 14 }}>*</span>)}<span style={{ fontSize: 11, color: C.muted, marginLeft: 4 }}>{rating>0?Number(rating).toFixed(1):"N/A"}</span></div>;
  return (
    <div>
      {selectedVendor && <VendorWorkOrdersModal vendor={selectedVendor} lang={lang} onClose={() => setSelectedVendor(null)} />}
      {editItem && <EditModal lang={lang} title={t(lang,"vendors")} data={editItem} fields={[{key:"name",label:t(lang,"companyName")},{key:"specialty",label:t(lang,"specialty")},{key:"contact",label:t(lang,"contact")},{key:"phone",label:t(lang,"phone")},{key:"email",label:t(lang,"email")},{key:"status",label:t(lang,"status"),options:["Active","Inactive"]},{key:"rating",label:t(lang,"rating")}]} onSave={saveEdit} onClose={() => setEditItem(null)} />}
      {deleteItem && <ConfirmDel lang={lang} name={deleteItem.name} onConfirm={confirmDelete} onClose={() => setDeleteItem(null)} />}
      <ErrBanner msg={error} onDismiss={() => setError(null)} />
      <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 18 }}><Btn onClick={() => setShowForm(v => !v)}>{t(lang,"addVendor")}</Btn></div>
      {showForm && (
        <div style={{ background: C.card, border: `1px solid ${C.accent}44`, borderRadius: 10, padding: 20, marginBottom: 18 }}>
          <div style={{ color: C.accent, fontWeight: 700, marginBottom: 14, fontSize: 13, textTransform: "uppercase" }}>{t(lang,"registerVendor")}</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
            <Input label={t(lang,"companyName")} value={form.name} onChange={f("name")} />
            <Input label={t(lang,"specialty")} value={form.specialty} onChange={f("specialty")} />
            <Input label={t(lang,"contact")} value={form.contact} onChange={f("contact")} />
            <Input label={t(lang,"phone")} value={form.phone} onChange={f("phone")} />
            <Input label={t(lang,"email")} value={form.email} onChange={f("email")} />
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
            <Btn onClick={submit} disabled={saving}>{saving?t(lang,"saving"):t(lang,"register")}</Btn>
            <Btn variant="secondary" onClick={() => setShowForm(false)}>{t(lang,"cancel")}</Btn>
          </div>
        </div>
      )}
      {loading ? <Spinner lang={lang} /> : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))", gap: 14 }}>
          {vendors.map(v => (
            <div key={v.id} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 20 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 12 }}>
                <div><div style={{ fontSize: 15, fontWeight: 700, color: C.text }}>{v.name}</div><div style={{ fontSize: 11, color: C.muted }}>{v.specialty}</div></div>
                <Badge label={v.status} color={statusColor(v.status)} />
              </div>
              <Stars rating={v.rating} />
              <div style={{ marginTop: 12, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, fontSize: 12 }}>
                {[[t(lang,"contact"),v.contact],[t(lang,"phone"),v.phone],[t(lang,"email"),v.email]].map(([lbl,val]) => (
                  <div key={lbl}><div style={{ color: C.muted, fontSize: 10, textTransform: "uppercase" }}>{lbl}</div><div style={{ color: C.subtle, marginTop: 2 }}>{val||"—"}</div></div>
                ))}
                <div><div style={{ color: C.muted, fontSize: 10, textTransform: "uppercase" }}>{t(lang,"openOrders")}</div><div style={{ color: (v.open_orders||0)>0?C.accent:C.subtle, marginTop: 2, fontWeight: (v.open_orders||0)>0?700:400 }}>{v.open_orders||0}</div></div>
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
                <button onClick={() => setSelectedVendor(v)} style={{ flex: 1, background: C.blue+"22", color: C.blue, border: `1px solid ${C.blue}44`, borderRadius: 6, padding: "7px 10px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>{t(lang,"workOrdersBtn")}</button>
                {isAdmin && <><Btn small onClick={() => setEditItem(v)} color={C.accent}>{t(lang,"edit")}</Btn><Btn small variant="danger" onClick={() => setDeleteItem(v)}>{t(lang,"delete")}</Btn></>}
              </div>
            </div>
          ))}
          {vendors.length===0 && <div style={{ color: C.muted, fontSize: 13 }}>{t(lang,"noVendors")}</div>}
        </div>
      )}
    </div>
  );
}

function PMUpload({ assets, workOrders, onAssetsImported, onWorkOrdersGenerated, lang, sites }) {
  const [generating, setGenerating] = useState(false); const [uploading, setUploading] = useState(false);
  const [error, setError] = useState(null); const [success, setSuccess] = useState(null);
  const pmDueCount = assets.filter(a => { if (!a.pm_frequency) return false; if (!a.last_pm_date) return true; const now=new Date(); const last=new Date(a.last_pm_date); return (now.getFullYear()-last.getFullYear())*12+(now.getMonth()-last.getMonth())>=a.pm_frequency; }).length;

  const generatePMWorkOrders = async () => {
    setGenerating(true); setError(null);
    const now=new Date(); const due=assets.filter(a => { if (!a.pm_frequency) return false; if (!a.last_pm_date) return true; const last=new Date(a.last_pm_date); return (now.getFullYear()-last.getFullYear())*12+(now.getMonth()-last.getMonth())>=a.pm_frequency; });
    if (!due.length) { setSuccess(t(lang,"pmDueMonth")); setGenerating(false); return; }
    const currentMonthStr = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,"0")}`;
    const alreadyGenerated = new Set((workOrders||[]).filter(w => w.pm_month===currentMonthStr).map(w => w.asset_id));
    const toCreate = due.filter(a => !alreadyGenerated.has(a.id));
    if (!toCreate.length) { setSuccess(t(lang,"pmAlreadyGenerated")); setGenerating(false); return; }
    const dueDate=new Date(now.getFullYear(),now.getMonth()+1,0).toISOString().split("T")[0];
    const newWOs=toCreate.map(a => ({ id: uid("WO"), title: `PM - ${a.name}`, asset: a.name, asset_id: a.id, category: a.category||null, site: a.location||null, priority: "Medium", status: "Open", assignee: null, start_date: TODAY, due: dueDate, vendor: null, pm_month: currentMonthStr }));
    const { error: err }=await supabase.from("work_orders").insert(newWOs);
    if (err) { setError(err.message); } else { setSuccess(`Generated ${newWOs.length}!`); onWorkOrdersGenerated(newWOs); }
    setGenerating(false);
  };

  const handleImport = (e) => {
    const file=e.target.files[0]; if (!file) return;
    setUploading(true); setError(null);
    const reader=new FileReader();
    reader.onload=async (evt) => {
      try {
        const data=XLSX.utils.sheet_to_json(XLSX.read(evt.target.result,{type:"binary"}).Sheets[Object.keys(XLSX.read(evt.target.result,{type:"binary"}).Sheets)[0]]);
        const records=data.map(row => ({ id: uid("AST"), name: row["Asset Name"]||row["name"]||"", category: row["Category"]||"", location: row["Site"]||"", value: row["Value"]?String(row["Value"]):"", status: "Operational", last_service: TODAY, next_service: null, pm_frequency: parseInt(row["PM Frequency (months)"]||1), pm_task: row["PM Task"]||"Scheduled Maintenance", last_pm_date: null })).filter(r => r.name);
        const { error: err }=await supabase.from("assets").insert(records);
        if (err) { setError(err.message); } else { setSuccess(`Imported ${records.length}!`); onAssetsImported(records); }
      } catch { setError("Failed to parse file."); }
      setUploading(false);
    };
    reader.readAsBinaryString(file);
  };

  return (
    <div>
      <ErrBanner msg={error} onDismiss={() => setError(null)} />
      <OkBanner msg={success} onDismiss={() => setSuccess(null)} />
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 24, marginBottom: 20 }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: C.text, marginBottom: 6 }}>{t(lang,"generatePMWorkOrders")}</div>
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginBottom: 20 }}>
          {[["📋",pmDueCount,t(lang,"assetsDueForPM"),C.accent],["🏭",assets.length,t(lang,"totalAssets"),C.blue],["📅",new Date().toLocaleString("default",{month:"long",year:"numeric"}),t(lang,"currentMonth"),C.green]].map(([icon,val,label,color]) => (
            <div key={label} style={{ background: C.surface, borderRadius: 8, padding: "12px 20px", borderLeft: `3px solid ${color}` }}><div style={{ fontSize: 22, fontWeight: 800, color: C.text, fontFamily: "monospace" }}>{val}</div><div style={{ fontSize: 12, color: C.muted }}>{label}</div></div>
          ))}
        </div>
        <Btn onClick={generatePMWorkOrders} disabled={generating||pmDueCount===0}>{generating?t(lang,"generating"):`${t(lang,"generate")} ${pmDueCount}`}</Btn>
      </div>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 24, marginBottom: 20 }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: C.text, marginBottom: 6 }}>{t(lang,"importAssetsExcel")}</div>
        <div style={{ fontSize: 13, color: C.subtle, marginBottom: 16 }}>Columns: Asset Name, Site, Category, Value, PM Frequency (months), PM Task</div>
        <label style={{ display: "inline-block", background: C.accent, color: "#fff", borderRadius: 6, padding: "10px 20px", fontSize: 13, fontWeight: 700, cursor: uploading?"not-allowed":"pointer", opacity: uploading?0.7:1 }}>
          {uploading?"Importing...":"📂 Choose Excel File"}
          <input type="file" accept=".xlsx,.xls" onChange={handleImport} style={{ display: "none" }} disabled={uploading} />
        </label>
      </div>

      <AnnualPMPlanUpload assets={assets} lang={lang} sites={sites} />
    </div>
  );
}

function AnnualPMPlanUpload({ assets, lang, sites }) {
  const [importing, setImporting] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);
  const [siteCounts, setSiteCounts] = useState([]);
  const [uploadSite, setUploadSite] = useState("— Select Site —");
  const [genSite, setGenSite] = useState("All Sites");
  const [manageSite, setManageSite] = useState("");
  const [showManage, setShowManage] = useState(false);

  useEffect(() => { loadSiteCounts(); }, []);

  const loadSiteCounts = async () => {
    const { data } = await supabase.from("maintenance_plans").select("site").eq("active", true);
    const counts = {};
    (data||[]).forEach(r => { counts[r.site] = (counts[r.site]||0) + 1; });
    setSiteCounts(Object.entries(counts).map(([site,count]) => ({ site, count })).sort((a,b) => b.count-a.count));
  };

  const handleImport = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    if (uploadSite === "— Select Site —") { setError("Please select a site before uploading."); return; }
    const { count } = await supabase.from("maintenance_plans").select("id", { count: "exact", head: true }).eq("site", uploadSite);
    if (count > 0) {
      if (!window.confirm(`${uploadSite} already has ${count} plan entries. Replace them with this new upload?`)) {
        e.target.value = "";
        return;
      }
      await supabase.from("maintenance_plans").delete().eq("site", uploadSite);
    }
    setImporting(true); setError(null);
    const reader = new FileReader();
    reader.onload = async (evt) => {
      try {
        const wb = XLSX.read(evt.target.result, { type: "binary" });
        const ws = wb.Sheets[wb.SheetNames[0]];
        const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
        const headerRowIdx = rows.findIndex(r => r[0] === "Equipment Name");
        if (headerRowIdx === -1) { setError("Could not find header row. Expected 'Equipment Name' in column A."); setImporting(false); return; }
        const weekHeaderRow = rows[headerRowIdx];
        const weekCols = [];
        for (let c = 7; c < weekHeaderRow.length; c++) {
          if (weekHeaderRow[c]) weekCols.push(c);
        }
        const dataRows = rows.slice(headerRowIdx + 1).filter(r => r[0]);

        const records = [];
        for (const r of dataRows) {
          const name = String(r[0] || "").trim();
          const code = String(r[1] || "").trim();
          const category = String(r[2] || "").trim();
          const site = uploadSite;
          if (!name) continue;

          // Match by unique code first (names like "Forklift" repeat across many assets)
          let found = code ? assets.find(a => a.serial_number === code) : assets.find(a => a.name.toLowerCase() === name.toLowerCase());
          if (!found) {
            const newAssetId = uid("AST");
            const newAsset = { id: newAssetId, name, category, location: site, status: "Operational", serial_number: code || null, last_service: TODAY, pm_frequency: 1, pm_task: "Scheduled Maintenance" };
            const { error: assetErr } = await supabase.from("assets").insert([newAsset]);
            if (!assetErr) { found = newAsset; assets.push(newAsset); }
          }
          // Find which codes appear in which week columns for this row
          const codesUsed = {};
          weekCols.forEach((c, weekIdx) => {
            const val = String(r[c] || "").trim().toUpperCase();
            if (val) {
              if (!codesUsed[val]) codesUsed[val] = weekIdx + 1;
            }
          });

          if (Object.keys(codesUsed).length === 0) {
            // default to Monthly if nothing marked
            codesUsed["M"] = 1;
          }

          Object.entries(codesUsed).forEach(([freq, firstWeek]) => {
            const startMonth = Math.ceil(firstWeek / 4.33) || 1;
            records.push({
              id: uid("PLN"),
              asset_id: found ? found.id : null,
              asset_name: name,
              equipment_code: code || null,
              category: category || null,
              site,
              task: "Scheduled Maintenance",
              frequency: freq,
              start_month: startMonth,
              start_week: firstWeek,
              active: true,
            });
          });
        }

        if (records.length === 0) { setError("No valid rows found."); setImporting(false); return; }
        const { error: err } = await supabase.from("maintenance_plans").insert(records);
        if (err) { setError(err.message); } else {
          setSuccess(`Imported ${records.length} maintenance plan entries for ${uploadSite}!`);
          loadSiteCounts();
        }
      } catch (ex) { setError("Failed to parse file: " + ex.message); }
      setImporting(false);
    };
    reader.readAsBinaryString(file);
  };

  const generateNow = async () => {
    setGenerating(true); setError(null);
    const siteParam = genSite === "All Sites" ? null : genSite;
    const { data, error: err } = await supabase.rpc("generate_due_pm_work_orders", { target_site: siteParam });
    if (err) { setError(err.message); } else {
      const created = data?.[0]?.created_count ?? 0;
      setSuccess(`Generated ${created} work order(s) for ${genSite}.`);
    }
    setGenerating(false);
  };

  const totalPlans = siteCounts.reduce((s,x) => s+x.count, 0);

  return (
    <div style={{ background: C.card, border: `1px solid ${C.purple}44`, borderRadius: 10, padding: 24 }}>
      <div style={{ fontSize: 14, fontWeight: 700, color: C.text, marginBottom: 6 }}>📅 Annual Maintenance Plan</div>
      <div style={{ fontSize: 13, color: C.subtle, marginBottom: 16 }}>
        Upload your 52-week PM plan per site (Equipment Name, Code, Category, then W1-W52 columns marked W/M/Q/S/A). Work orders auto-generate weekly, or trigger manually per site below.
      </div>
      <ErrBanner msg={error} onDismiss={() => setError(null)} />
      <OkBanner msg={success} onDismiss={() => setSuccess(null)} />

      {/* Per-site breakdown */}
      <div style={{ display: "flex", gap: 10, marginBottom: 20, flexWrap: "wrap" }}>
        <div style={{ background: C.surface, borderRadius: 8, padding: "12px 20px", borderLeft: `3px solid ${C.purple}` }}>
          <div style={{ fontSize: 22, fontWeight: 800, color: C.text, fontFamily: "monospace" }}>{totalPlans}</div>
          <div style={{ fontSize: 12, color: C.muted }}>Total plan entries</div>
        </div>
        {siteCounts.map(s => (
          <div key={s.site} style={{ background: C.surface, borderRadius: 8, padding: "12px 20px", borderLeft: `3px solid ${C.blue}` }}>
            <div style={{ fontSize: 18, fontWeight: 800, color: C.text, fontFamily: "monospace" }}>{s.count}</div>
            <div style={{ fontSize: 12, color: C.muted }}>{s.site}</div>
          </div>
        ))}
      </div>

      {/* Upload */}
      <div style={{ background: C.surface, borderRadius: 8, padding: 16, marginBottom: 16 }}>
        <div style={{ fontSize: 12, color: C.muted, textTransform: "uppercase", marginBottom: 10 }}>Upload Plan For Site</div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <select value={uploadSite} onChange={e => setUploadSite(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "9px 12px", color: C.text, fontSize: 13, minWidth: 160 }}>
            {sites.map(s => <option key={s}>{s}</option>)}
          </select>
          <label style={{ display: "inline-block", background: C.purple, color: "#fff", borderRadius: 6, padding: "10px 20px", fontSize: 13, fontWeight: 700, cursor: importing?"not-allowed":"pointer", opacity: importing?0.7:1 }}>
            {importing ? "Importing..." : "📂 Upload Annual Plan"}
            <input type="file" accept=".xlsx,.xls" onChange={handleImport} style={{ display: "none" }} disabled={importing} />
          </label>
        </div>
      </div>
      {/* Manage */}
      <div style={{ background: C.surface, borderRadius: 8, padding: 16, marginBottom: 16 }}>
        <div style={{ fontSize: 12, color: C.muted, textTransform: "uppercase", marginBottom: 10 }}>Manage Existing Plan</div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <select value={manageSite} onChange={e => setManageSite(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "9px 12px", color: C.text, fontSize: 13, minWidth: 160 }}>
            <option value="">— Select Site —</option>
            {siteCounts.map(s => <option key={s.site}>{s.site}</option>)}
          </select>
          <Btn onClick={() => setShowManage(true)} disabled={!manageSite} color={C.blue}>📋 View / Edit Plan</Btn>
        </div>
      </div>
      {/* Generate */}
      <div style={{ background: C.surface, borderRadius: 8, padding: 16 }}>
        <div style={{ fontSize: 12, color: C.muted, textTransform: "uppercase", marginBottom: 10 }}>Generate Work Orders</div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <select value={genSite} onChange={e => setGenSite(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "9px 12px", color: C.text, fontSize: 13, minWidth: 160 }}>
            <option>All Sites</option>
            {siteCounts.map(s => <option key={s.site}>{s.site}</option>)}
          </select>
          <Btn onClick={generateNow} disabled={generating} color={C.green}>{generating ? "Generating..." : "⚡ Generate Now"}</Btn>
        </div>
      </div>

      {showManage && <PlanManageModal site={manageSite} onClose={() => { setShowManage(false); loadSiteCounts(); }} lang={lang} />}
    </div>
  );
}

function PlanManageModal({ site, onClose, lang }) {
  const [plans, setPlans] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editItem, setEditItem] = useState(null);
  const [showAdd, setShowAdd] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [form, setForm] = useState({ asset_name: "", equipment_code: "", category: "", task: "Scheduled Maintenance", frequency: "M", start_month: "1", start_week: "1" });
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));

  useEffect(() => { loadPlans(); }, []);

  const loadPlans = async () => {
    setLoading(true);
    const { data } = await supabase.from("maintenance_plans").select("*").eq("site", site).order("asset_name");
    setPlans(data || []);
    setLoading(false);
  };

  const savePlan = async () => {
    if (!form.asset_name) { setError("Asset name required."); return; }
    setSaving(true);
    const record = { id: uid("PLN"), asset_id: null, asset_name: form.asset_name, equipment_code: form.equipment_code||null, category: form.category||null, site, task: form.task, frequency: form.frequency, start_month: parseInt(form.start_month)||1, start_week: parseInt(form.start_week)||1, active: true };
    const { error: err } = await supabase.from("maintenance_plans").insert([record]);
    if (err) { setError(err.message); } else { setPlans(prev => [...prev, record]); setForm({ asset_name: "", equipment_code: "", category: "", task: "Scheduled Maintenance", frequency: "M", start_month: "1", start_week: "1" }); setShowAdd(false); }
    setSaving(false);
  };

  const updatePlan = async (updated) => {
    const { error: err } = await supabase.from("maintenance_plans").update(updated).eq("id", updated.id);
    if (!err) { setPlans(prev => prev.map(p => p.id===updated.id?updated:p)); setEditItem(null); } else setError(err.message);
  };

  const deletePlan = async (id) => {
    await supabase.from("maintenance_plans").delete().eq("id", id);
    setPlans(prev => prev.filter(p => p.id !== id));
  };

  const exportExcel = () => {
    const wb = XLSX.utils.book_new();
    const rows = plans.map(p => ({
      "Asset Name": p.asset_name, "Equipment Code": p.equipment_code||"", "Category": p.category||"",
      "Task": p.task, "Frequency": p.frequency, "Start Month": p.start_month, "Start Week": p.start_week,
    }));
    const ws = XLSX.utils.json_to_sheet(rows);
    XLSX.utils.book_append_sheet(wb, ws, "PM Plan");
    XLSX.writeFile(wb, `${site}_PM_Plan_Export.xlsx`);
  };

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 1000, padding: 16, overflowY: "auto" }}>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, width: "100%", maxWidth: 1000, marginTop: 20, marginBottom: 20 }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <div style={{ fontSize: 17, fontWeight: 700, color: C.text }}>📋 {site} — Maintenance Plan</div>
            <div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{plans.length} entries</div>
          </div>
          <button onClick={onClose} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 18, padding: "2px 10px" }}>✕</button>
        </div>
        <div style={{ padding: 24 }}>
          <ErrBanner msg={error} onDismiss={() => setError(null)} />
          <div style={{ display: "flex", gap: 10, marginBottom: 16 }}>
            <Btn small onClick={() => setShowAdd(v => !v)}>+ Add Entry</Btn>
            <Btn small onClick={exportExcel} color={C.green}>📥 Export Excel</Btn>
          </div>

          {showAdd && (
            <div style={{ background: C.surface, border: `1px solid ${C.accent}44`, borderRadius: 8, padding: 16, marginBottom: 16 }}>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10 }}>
                <Input label="Asset Name" value={form.asset_name} onChange={f("asset_name")} />
                <Input label="Code" value={form.equipment_code} onChange={f("equipment_code")} />
                <Input label="Category" value={form.category} onChange={f("category")} />
                <Input label="Task" value={form.task} onChange={f("task")} />
                <Sel label="Frequency" value={form.frequency} onChange={f("frequency")} options={["W","M","Q","S","A"]} />
                <Input label="Start Month" value={form.start_month} onChange={f("start_month")} type="number" />
                <Input label="Start Week" value={form.start_week} onChange={f("start_week")} type="number" />
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                <Btn small onClick={savePlan} disabled={saving}>Save</Btn>
                <Btn small variant="secondary" onClick={() => setShowAdd(false)}>Cancel</Btn>
              </div>
            </div>
          )}

          {loading ? <Spinner lang={lang} /> : (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
                  {["Asset Name","Code","Category","Task","Freq","Start Mo.","Start Wk","Last Gen","Actions"].map(h => <th key={h} style={{ textAlign: "left", padding: "8px 10px", fontSize: 11, color: C.muted, fontWeight: 600, textTransform: "uppercase" }}>{h}</th>)}
                </tr></thead>
                <tbody>
                  {plans.map((p,i) => (
                    <tr key={p.id} style={{ borderBottom: `1px solid ${C.border}22`, background: i%2===0?"transparent":C.surface+"44" }}>
                      <td style={{ padding: "8px 10px", color: C.text, fontWeight: 600 }}>{p.asset_name}</td>
                      <td style={{ padding: "8px 10px", color: C.subtle, fontFamily: "monospace", fontSize: 11 }}>{p.equipment_code||"—"}</td>
                      <td style={{ padding: "8px 10px", color: C.subtle }}>{p.category||"—"}</td>
                      <td style={{ padding: "8px 10px", color: C.subtle }}>{p.task}</td>
                      <td style={{ padding: "8px 10px" }}><Badge label={p.frequency} color={C.accent} /></td>
                      <td style={{ padding: "8px 10px", color: C.subtle }}>{p.start_month}</td>
                      <td style={{ padding: "8px 10px", color: C.subtle }}>{p.start_week}</td>
                      <td style={{ padding: "8px 10px", color: C.muted, fontSize: 11 }}>{p.last_generated_date||"—"}</td>
                      <td style={{ padding: "8px 10px" }}>
                        <div style={{ display: "flex", gap: 6 }}>
                          <Btn small onClick={() => setEditItem(p)} color={C.blue}>Edit</Btn>
                          <Btn small variant="danger" onClick={() => deletePlan(p.id)}>Del</Btn>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {plans.length===0 && <tr><td colSpan={9} style={{ padding: 32, textAlign: "center", color: C.muted }}>No plan entries.</td></tr>}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
      {editItem && (
        <EditModal lang={lang} title="Plan Entry" data={editItem} fields={[{key:"asset_name",label:"Asset Name"},{key:"equipment_code",label:"Code"},{key:"category",label:"Category"},{key:"task",label:"Task"},{key:"frequency",label:"Frequency",options:["W","M","Q","S","A"]},{key:"start_month",label:"Start Month"},{key:"start_week",label:"Start Week"}]} onSave={updatePlan} onClose={() => setEditItem(null)} />
      )}
    </div>
  );
}
function LowStockAlerts({ lang, isSupervisor }) {
  const [alerts, setAlerts] = useState([]);
  useEffect(() => {
    Promise.all([
      supabase.from("asset_parts").select("*"),
      supabase.from("model_parts").select("*"),
      supabase.from("subcategory_parts").select("*"),
    ]).then(([apRes, mpRes, scRes]) => {
      const ap = (apRes.data||[]).filter(p => (p.stock_quantity||0) <= (p.min_stock_level||1)).map(p => ({ ...p, source: "asset" }));
      const mp = (mpRes.data||[]).filter(p => (p.stock_quantity||0) <= (p.min_stock_level||1)).map(p => ({ ...p, asset_name: p.model, source: "model" }));
      const sc = (scRes.data||[]).filter(p => (p.stock_quantity||0) <= (p.min_stock_level||1)).map(p => ({ ...p, asset_name: `${p.category} / ${p.subcategory}`, source: "subcategory" }));
      setAlerts([...ap,...mp,...sc]);
    });
  }, []);
  if (!alerts.length || !isSupervisor) return null;
  return (
    <div style={{ background: C.yellow+"11", border: `1px solid ${C.yellow}44`, borderRadius: 10, padding: 16, marginBottom: 20 }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: C.yellow, marginBottom: 10 }}>⚠️ {t(lang,"lowStockAlerts")} ({alerts.length})</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {alerts.slice(0,5).map(a => (
          <div key={a.id} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: C.subtle }}>
            <span><strong style={{ color: C.text }}>{a.part_name}</strong> — {a.asset_name}</span>
            <span style={{ color: a.stock_quantity===0?C.red:C.yellow, fontWeight: 700 }}>{a.stock_quantity===0?t(lang,"outOfStock"):`${a.stock_quantity} left (min: ${a.min_stock_level})`}</span>
          </div>
        ))}
        {alerts.length > 5 && <div style={{ fontSize: 11, color: C.muted }}>+{alerts.length-5} more</div>}
      </div>
    </div>
  );
}
function InsuranceExpiryAlerts({ lang, isEngineer }) {
  const [expiring, setExpiring] = useState([]);
  useEffect(() => {
    const soon = new Date(); soon.setDate(soon.getDate()+30);
    const soonStr = soon.toISOString().split("T")[0];
    Promise.all([
      supabase.from("insurance_policies").select("*").not("expiry_date","is",null).lte("expiry_date",soonStr).order("expiry_date"),
      supabase.from("insurance_policy_assets").select("policy_id"),
    ]).then(([pRes, lRes]) => {
      const counts = {};
      (lRes.data||[]).forEach(l => { counts[l.policy_id] = (counts[l.policy_id]||0)+1; });
      setExpiring((pRes.data||[]).map(p => ({ ...p, assetCount: counts[p.id]||0 })));
    });
  }, []);
  if (!expiring.length || !isEngineer) return null;
  return (
    <div style={{ background: C.red+"11", border: `1px solid ${C.red}44`, borderRadius: 10, padding: 16, marginBottom: 20 }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: C.red, marginBottom: 10 }}>🛡️ {t(lang,"insuranceExpiringAlerts")} ({expiring.length})</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {expiring.slice(0,5).map(p => (
          <div key={p.id} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: C.subtle }}>
            <span><strong style={{ color: C.text }}>{p.provider||"—"}</strong> {p.policy_number?`(${p.policy_number})`:""} — {p.assetCount} {t(lang,"assets")}</span>
            <span style={{ color: p.expiry_date<TODAY?C.red:C.yellow, fontWeight: 700 }}>{p.expiry_date<TODAY?t(lang,"expired"):t(lang,"expiresOn")} {fmtDate(p.expiry_date)}</span>
          </div>
        ))}
        {expiring.length > 5 && <div style={{ fontSize: 11, color: C.muted }}>+{expiring.length-5} more</div>}
      </div>
    </div>
  );
}
function Overview({ workOrders, assets, vendors, lang, isSupervisor, isEngineer }) {
  const open=workOrders.filter(w => w.status!=="Completed").length;
  const critical=workOrders.filter(w => w.priority==="Critical").length;
  const opAssets=assets.filter(a => a.status==="Operational").length;
  const downAssets=assets.filter(a => a.status==="Under Maintenance").length;
  const activeVendors=vendors.filter(v => v.status==="Active").length;
  const overdue=workOrders.filter(w => w.due&&w.due<=TODAY&&w.status!=="Completed").length;
  const pmDue=assets.filter(a => { if (!a.pm_frequency) return false; if (!a.last_pm_date) return true; const now=new Date(); const last=new Date(a.last_pm_date); return (now.getFullYear()-last.getFullYear())*12+(now.getMonth()-last.getMonth())>=a.pm_frequency; }).length;
  return (
    <div>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 24 }}>
        <StatCard icon="🔧" label={t(lang,"openWorkOrders")} value={open} sub={`${critical} ${t(lang,"critical")}`} color={C.accent} />
        <StatCard icon="🏭" label={t(lang,"operationalAssets")} value={`${opAssets}/${assets.length}`} sub={t(lang,"assetStatus")} color={C.green} />
        <StatCard icon="🚨" label={t(lang,"assetsDown")} value={downAssets} sub={t(lang,"underMaintenance")} color={C.red} />
        <StatCard icon="⚠️" label={t(lang,"overdueAtRisk")} value={overdue} sub={t(lang,"pastDueDate")} color={C.yellow} />
        <StatCard icon="📋" label={t(lang,"pmDueMonth")} value={pmDue} sub={t(lang,"preventiveMaintenance")} color={C.blue} />
        <StatCard icon="🤝" label={t(lang,"activeVendors")} value={activeVendors} sub={t(lang,"contractorsOnFile")} color={C.purple} />
      </div>
      <LowStockAlerts lang={lang} isSupervisor={isSupervisor} />
      <InsuranceExpiryAlerts lang={lang} isEngineer={isEngineer} />
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: 16 }}>
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 20 }}>
          <div style={{ fontSize: 12, color: C.muted, textTransform: "uppercase", letterSpacing: "0.07em", fontWeight: 600, marginBottom: 14 }}>{t(lang,"recentWorkOrders")}</div>
          {workOrders.slice(0,5).map(wo => (
            <div key={wo.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 0", borderBottom: `1px solid ${C.border}22`, flexWrap: "wrap", gap: 6 }}>
              <div><div style={{ fontSize: 13, color: C.text, fontWeight: 600 }}>{wo.title}</div><div style={{ fontSize: 11, color: C.muted }}>{wo.asset}</div></div>
              <div style={{ display: "flex", gap: 6 }}><Badge label={wo.priority} color={priorityColor(wo.priority)} /><Badge label={wo.status} color={statusColor(wo.status)} /></div>
            </div>
          ))}
          {workOrders.length===0 && <div style={{ color: C.muted, fontSize: 13 }}>{t(lang,"noWorkOrdersFound")}</div>}
        </div>
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 20 }}>
          <div style={{ fontSize: 12, color: C.muted, textTransform: "uppercase", letterSpacing: "0.07em", fontWeight: 600, marginBottom: 14 }}>{t(lang,"assetsBySite")}</div>
          {[...new Set(assets.map(a => a.location).filter(Boolean))].sort().map(site => {
            const count=assets.filter(a => a.location===site).length; if (!count) return null;
            const op=assets.filter(a => a.location===site&&a.status==="Operational").length;
            const down=assets.filter(a => a.location===site&&a.status==="Under Maintenance").length;
            return <div key={site} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <span style={{ fontSize: 13, color: C.subtle }}>{site}</span>
              <div style={{ display: "flex", gap: 8 }}>
                <span style={{ fontSize: 11, color: C.green }}>{op} ok</span>
                {down>0 && <span style={{ fontSize: 11, color: C.red }}>{down} {t(lang,"assetsDown")}</span>}
                <span style={{ fontSize: 13, color: C.text, fontWeight: 600 }}>{count}</span>
              </div>
            </div>;
          })}
        </div>
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 20 }}>
          <div style={{ fontSize: 12, color: C.muted, textTransform: "uppercase", letterSpacing: "0.07em", fontWeight: 600, marginBottom: 14 }}>{t(lang,"assetsByCategory")}</div>
          {[...new Set(assets.map(a => a.category).filter(Boolean))].sort().map(cat => {
            const count=assets.filter(a => a.category===cat).length; if (!count) return null;
            const op=assets.filter(a => a.category===cat&&a.status==="Operational").length;
            const down=assets.filter(a => a.category===cat&&a.status==="Under Maintenance").length;
            return <div key={cat} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <span style={{ fontSize: 13, color: C.subtle }}>{CATEGORY_ICONS[cat]||"🔧"} {cat}</span>
              <div style={{ display: "flex", gap: 8 }}>
                <span style={{ fontSize: 11, color: C.green }}>{op} ok</span>
                {down>0 && <span style={{ fontSize: 11, color: C.red }}>{down} {t(lang,"assetsDown")}</span>}
                <span style={{ fontSize: 13, color: C.text, fontWeight: 600 }}>{count}</span>
              </div>
            </div>;
          })}
        </div>
      </div>
    </div>
  );
}

function MaintenanceCalendar({ workOrders, assets, lang }) {
  const now = new Date();
  const [currentMonth, setCurrentMonth] = useState(now.getMonth());
  const [currentYear, setCurrentYear] = useState(now.getFullYear());
  const [selectedDay, setSelectedDay] = useState(null);
  const [filter, setFilter] = useState("All");

  const monthNames = lang === "ar"
    ? ["يناير","فبراير","مارس","أبريل","مايو","يونيو","يوليو","أغسطس","سبتمبر","أكتوبر","نوفمبر","ديسمبر"]
    : ["January","February","March","April","May","June","July","August","September","October","November","December"];
  const dayNames = lang === "ar"
    ? ["أحد","إثن","ثلا","أرب","خمي","جمع","سبت"]
    : ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];

  const prevMonth = () => { if (currentMonth===0){setCurrentMonth(11);setCurrentYear(y=>y-1);}else setCurrentMonth(m=>m-1); setSelectedDay(null); };
  const nextMonth = () => { if (currentMonth===11){setCurrentMonth(0);setCurrentYear(y=>y+1);}else setCurrentMonth(m=>m+1); setSelectedDay(null); };

  const daysInMonth = new Date(currentYear, currentMonth+1, 0).getDate();
  const firstDayOfMonth = new Date(currentYear, currentMonth, 1).getDay();

  const getEventsForDay = (day) => {
    const dateStr = `${currentYear}-${String(currentMonth+1).padStart(2,"0")}-${String(day).padStart(2,"0")}`;
    const events = [];
    workOrders.forEach(wo => {
      if (wo.due===dateStr&&(filter==="All"||filter==="Work Orders")) events.push({ type: "work_order", title: wo.title, asset: wo.asset, status: wo.status, priority: wo.priority, color: wo.status==="Completed"?C.green:wo.due<=TODAY&&wo.status!=="Completed"?C.red:priorityColor(wo.priority) });
      if (wo.start_date===dateStr&&(filter==="All"||filter==="Work Orders")) events.push({ type: "work_order_start", title: `▶ ${wo.title}`, asset: wo.asset, status: wo.status, color: C.blue });
    });
    assets.forEach(a => { if (a.next_service===dateStr&&(filter==="All"||filter==="PM")) events.push({ type: "pm", title: `PM: ${a.name}`, asset: a.name, color: C.yellow }); });
    return events;
  };

  const selectedEvents = selectedDay ? getEventsForDay(selectedDay) : [];
  const eventCounts = {};
  for (let d=1;d<=daysInMonth;d++) eventCounts[d]=getEventsForDay(d).length;

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20, flexWrap: "wrap", gap: 10 }}>
        <div style={{ fontSize: 18, fontWeight: 700, color: C.text }}>{t(lang,"maintenanceCalendar")}</div>
        <div style={{ display: "flex", gap: 6 }}>
          {["All","Work Orders","PM"].map(f => <button key={f} onClick={() => setFilter(f)} style={{ background: filter===f?C.accent:C.card, color: filter===f?"#fff":C.muted, border: `1px solid ${filter===f?C.accent:C.border}`, borderRadius: 6, padding: "6px 14px", fontSize: 12, cursor: "pointer", fontWeight: 600 }}>{f==="All"?t(lang,"all"):f==="Work Orders"?t(lang,"workOrders"):t(lang,"pmPlanner")}</button>)}
        </div>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 320px", gap: 20, alignItems: "start" }}>
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, overflow: "hidden" }}>
          <div style={{ padding: "16px 20px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <button onClick={prevMonth} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, color: C.text, cursor: "pointer", padding: "6px 14px", fontSize: 16 }}>‹</button>
            <div style={{ fontSize: 16, fontWeight: 700, color: C.text }}>{monthNames[currentMonth]} {currentYear}</div>
            <button onClick={nextMonth} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, color: C.text, cursor: "pointer", padding: "6px 14px", fontSize: 16 }}>›</button>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", borderBottom: `1px solid ${C.border}` }}>
            {dayNames.map(d => <div key={d} style={{ padding: "10px 0", textAlign: "center", fontSize: 11, color: C.muted, fontWeight: 600, textTransform: "uppercase" }}>{d}</div>)}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)" }}>
            {Array.from({ length: firstDayOfMonth }).map((_,i) => <div key={`e-${i}`} style={{ padding: "10px 0", minHeight: 60, borderRight: `1px solid ${C.border}22`, borderBottom: `1px solid ${C.border}22` }} />)}
            {Array.from({ length: daysInMonth }).map((_,i) => {
              const day=i+1;
              const dateStr=`${currentYear}-${String(currentMonth+1).padStart(2,"0")}-${String(day).padStart(2,"0")}`;
              const isToday=dateStr===TODAY; const isSelected=selectedDay===day;
              const count=eventCounts[day]; const events=getEventsForDay(day);
              const hasOverdue=events.some(e => e.color===C.red); const hasPM=events.some(e => e.type==="pm");
              return (
                <div key={day} onClick={() => setSelectedDay(day===selectedDay?null:day)} style={{ padding: "8px 6px", minHeight: 60, borderRight: `1px solid ${C.border}22`, borderBottom: `1px solid ${C.border}22`, cursor: count>0?"pointer":"default", background: isSelected?C.accent+"22":isToday?C.blue+"11":"transparent", transition: "background 0.15s" }}>
                  <div style={{ width: 26, height: 26, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", background: isToday?C.blue:isSelected?C.accent:"transparent", color: isToday||isSelected?"#fff":C.text, fontSize: 13, fontWeight: isToday?700:400, margin: "0 auto 4px" }}>{day}</div>
                  {count>0 && <div style={{ display: "flex", justifyContent: "center", gap: 3, flexWrap: "wrap" }}>
                    {hasOverdue && <div style={{ width: 7, height: 7, borderRadius: "50%", background: C.red }} />}
                    {hasPM && <div style={{ width: 7, height: 7, borderRadius: "50%", background: C.yellow }} />}
                    {!hasOverdue&&!hasPM&&count>0 && <div style={{ width: 7, height: 7, borderRadius: "50%", background: C.accent }} />}
                    {count>2 && <div style={{ fontSize: 9, color: C.muted }}>+{count-1}</div>}
                  </div>}
                </div>
              );
            })}
          </div>
          <div style={{ padding: "12px 20px", borderTop: `1px solid ${C.border}`, display: "flex", gap: 16, flexWrap: "wrap" }}>
            {[["🔴",t(lang,"overdue")],["🟡","PM"],["🟠",t(lang,"workOrders")],["🔵","Today"]].map(([dot,label]) => (
              <div key={label} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: C.muted }}><span>{dot}</span> {label}</div>
            ))}
          </div>
        </div>
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, padding: 20, position: "sticky", top: 20 }}>
          {selectedDay ? (
            <>
              <div style={{ fontSize: 15, fontWeight: 700, color: C.text, marginBottom: 4 }}>{monthNames[currentMonth]} {selectedDay}, {currentYear}</div>
              <div style={{ fontSize: 12, color: C.muted, marginBottom: 16 }}>{selectedEvents.length} event(s)</div>
              {selectedEvents.length===0 ? <div style={{ textAlign: "center", padding: 24, color: C.muted, fontSize: 13 }}>{t(lang,"noEventsThisDay")}</div> : (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {selectedEvents.map((ev,i) => (
                    <div key={i} style={{ background: ev.color+"11", border: `1px solid ${ev.color}44`, borderRadius: 8, padding: 12, borderLeft: `3px solid ${ev.color}` }}>
                      <div style={{ fontSize: 13, fontWeight: 700, color: C.text, marginBottom: 4 }}>{ev.title}</div>
                      {ev.asset && <div style={{ fontSize: 11, color: C.muted }}>📍 {ev.asset}</div>}
                      {ev.status && <div style={{ marginTop: 6 }}><Badge label={ev.status} color={statusColor(ev.status)} /></div>}
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div style={{ textAlign: "center", padding: 24 }}>
              <div style={{ fontSize: 32, marginBottom: 12 }}>🗓</div>
              <div style={{ fontSize: 13, color: C.muted }}>{t(lang,"clickDayToSee")}</div>
              <div style={{ marginTop: 20 }}>
                <div style={{ fontSize: 12, color: C.muted, marginBottom: 10, textTransform: "uppercase", fontWeight: 600 }}>{t(lang,"thisMonthLabel")}</div>
                {[[t(lang,"workOrdersDue"),workOrders.filter(w => { const d=new Date(w.due||""); return d.getMonth()===currentMonth&&d.getFullYear()===currentYear; }).length,C.accent],[t(lang,"pmScheduled"),assets.filter(a => { const d=new Date(a.next_service||""); return d.getMonth()===currentMonth&&d.getFullYear()===currentYear; }).length,C.yellow],[t(lang,"overdue"),workOrders.filter(w => w.due&&w.due<=TODAY&&w.status!=="Completed").length,C.red]].map(([label,count,color]) => (
                  <div key={label} style={{ display: "flex", justifyContent: "space-between", padding: "8px 0", borderBottom: `1px solid ${C.border}22` }}>
                    <span style={{ fontSize: 13, color: C.subtle }}>{label}</span>
                    <span style={{ fontSize: 13, fontWeight: 700, color }}>{count}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ChecklistExecutionDetail({ execution, onClose, lang }) {
  const [items, setItems] = useState([]);
  const [responses, setResponses] = useState({});
  const [loading, setLoading] = useState(true);

  useEffect(() => { load(); }, []);
  const load = async () => {
    setLoading(true);
    const [itemsRes, respRes] = await Promise.all([
      supabase.from("checklist_items").select("*").eq("checklist_id", execution.checklist_id).order("item_number"),
      supabase.from("checklist_responses").select("*").eq("execution_id", execution.id),
    ]);
    const respMap = {}; (respRes.data||[]).forEach(r => { respMap[r.item_id] = r; });
    setItems(itemsRes.data||[]);
    setResponses(respMap);
    setLoading(false);
  };

  const itemLabel = (item) => lang==="ar" ? (item.item_ar||item.item_en) : (item.item_en||item.item_ar);
  const approverLine = execution.approval_status==="Approved"
    ? `${execution.approved_by||"—"}${execution.approver_role?` (${execution.approver_role})`:""}`
    : (execution.approval_status || t(lang,"pendingApproval"));

  const exportPDF = () => {
    exportDetailPDF({
      title: "CHECKLIST REPORT",
      subtitle: `${execution.asset_name} — ${execution.site||"—"}`,
      fields: [
        [t(lang,"assetName"), execution.asset_name], [t(lang,"site"), execution.site],
        [t(lang,"category"), execution.category],
        [t(lang,"date"), fmtDateTime(execution.created_at||execution.execution_date)],
        [t(lang,"status"), execution.status],
        [t(lang,"performedBy"), execution.executed_by ? `${execution.executed_by}${execution.performer_role?` (${execution.performer_role})`:""}` : null],
        [t(lang,"approvedBy"), approverLine],
      ],
      tableTitle: t(lang,"checklistItems"),
      tableHead: [t(lang,"item"), t(lang,"frequency"), t(lang,"result"), t(lang,"descriptionNotes")],
      tableRows: items.map(it => [itemLabel(it), it.frequency_label||it.frequency||"—", responses[it.id]?.result||"—", responses[it.id]?.notes||""]),
      filename: `Checklist_${(execution.asset_name||execution.id).replace(/\s+/g,"_")}_${TODAY}.pdf`,
    });
  };

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 1000, padding: 16, overflowY: "auto" }}>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, width: "100%", maxWidth: 720, marginTop: 20, marginBottom: 20 }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
          <div>
            <div style={{ fontSize: 17, fontWeight: 700, color: C.text }}>✅ {execution.asset_name}</div>
            <div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{execution.site||"—"} · {fmtDateTime(execution.created_at||execution.execution_date)}</div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={exportPDF} title={t(lang,"exportPDF")} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 13, padding: "4px 8px" }}>📄</button>
            <button onClick={onClose} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 18, padding: "2px 10px" }}>✕</button>
          </div>
        </div>
        <div style={{ padding: 24 }}>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 16, fontSize: 12, color: C.muted }}>
            <span>{t(lang,"performedBy")}: <strong style={{ color: C.text }}>{execution.executed_by||"—"}</strong>{execution.performer_role?` (${execution.performer_role})`:""}</span>
            <span>{t(lang,"status")}: <strong style={{ color: C.text }}>{execution.status||"—"}</strong></span>
            <span>{t(lang,"approvedBy")}: <strong style={{ color: execution.approval_status==="Approved"?C.green:C.muted }}>{approverLine}</strong></span>
          </div>
          {loading ? <Spinner lang={lang} /> : items.length===0 ? (
            <div style={{ textAlign: "center", padding: 24, color: C.muted, fontSize: 13 }}>{t(lang,"noChecklistsFound")}</div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
                  {[t(lang,"item"),t(lang,"frequency"),t(lang,"result"),t(lang,"descriptionNotes")].map(h => <th key={h} style={{ textAlign: "left", padding: "8px 10px", fontSize: 11, color: C.muted, fontWeight: 600, textTransform: "uppercase" }}>{h}</th>)}
                </tr></thead>
                <tbody>
                  {items.map((it,i) => {
                    const r = responses[it.id];
                    return (
                      <tr key={it.id} style={{ borderBottom: `1px solid ${C.border}22`, background: i%2===0?"transparent":C.surface+"44" }}>
                        <td style={{ padding: "8px 10px", color: C.text }}>{CAT_ICONS[it.category]||""} {itemLabel(it)}</td>
                        <td style={{ padding: "8px 10px", color: C.subtle }}>{it.frequency_label||it.frequency||"—"}</td>
                        <td style={{ padding: "8px 10px" }}>{r?.result ? <Badge label={r.result} color={r.result==="PASS"?C.green:r.result==="FAIL"?C.red:C.muted} /> : <span style={{ color: C.muted }}>—</span>}</td>
                        <td style={{ padding: "8px 10px", color: C.subtle }}>{r?.notes||"—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Reports({ workOrders, assets, vendors, lang, issues, sites }) {
  const exportToExcel = () => {
    const wb = XLSX.utils.book_new();
    const woData = workOrders.map(wo => ({ "ID": wo.id, "Title": wo.title, "Asset": wo.asset, "Priority": wo.priority, "Status": wo.status, "Vendor": wo.vendor||"—", "Start Date": wo.start_date||"—", "Due Date": wo.due||"—" }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(woData), "Work Orders");
    const assetData = assets.map(a => ({ "ID": a.id, "Asset Code": a.asset_code||"—", "Name": a.name, "Category": a.category, "Subcategory": a.subcategory||"—", "Site": a.location, "Status": a.status, "Value": a.value||"—", "PM Frequency": a.pm_frequency||"—", "Last PM": a.last_pm_date||"Never", "Next Service": a.next_service||"—" }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(assetData), "Assets");
    const vendorData = vendors.map(v => ({ "Name": v.name, "Specialty": v.specialty||"—", "Contact": v.contact||"—", "Phone": v.phone||"—", "Email": v.email||"—", "Status": v.status, "Rating": v.rating||"N/A", "Open Orders": v.open_orders||0 }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(vendorData), "Vendors");
    const totalWOs=workOrders.length; const completedWOs=workOrders.filter(w => w.status==="Completed").length; const overdueWOs=workOrders.filter(w => w.due&&w.due<=TODAY&&w.status!=="Completed").length; const operationalAssets=assets.filter(a => a.status==="Operational").length; const pmDue=assets.filter(a => { if (!a.pm_frequency) return false; if (!a.last_pm_date) return true; const now=new Date(); const last=new Date(a.last_pm_date); return (now.getFullYear()-last.getFullYear())*12+(now.getMonth()-last.getMonth())>=a.pm_frequency; }).length;
    const kpiData = [{ "KPI": "Total Work Orders", "Value": totalWOs },{ "KPI": "Completed", "Value": completedWOs },{ "KPI": "Completion Rate", "Value": `${totalWOs>0?Math.round((completedWOs/totalWOs)*100):0}%` },{ "KPI": "Overdue", "Value": overdueWOs },{ "KPI": "Total Assets", "Value": assets.length },{ "KPI": "Operational", "Value": operationalAssets },{ "KPI": "Uptime Rate", "Value": `${assets.length>0?Math.round((operationalAssets/assets.length)*100):0}%` },{ "KPI": "PM Compliance", "Value": `${assets.length>0?Math.round(((assets.length-pmDue)/assets.length)*100):0}%` },{ "KPI": "Active Vendors", "Value": vendors.filter(v => v.status==="Active").length },{ "KPI": "Generated", "Value": new Date().toLocaleString("en-GB") }];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(kpiData), "KPI Summary");
    XLSX.writeFile(wb, `Facility_Report_${TODAY}.xlsx`);
  };

  const exportToPDF = async () => {
    applyPlugin(jsPDF);
    const doc = new jsPDF();
    const totalWOs=workOrders.length; const completedWOs=workOrders.filter(w => w.status==="Completed").length; const overdueWOs=workOrders.filter(w => w.due&&w.due<=TODAY&&w.status!=="Completed").length; const operationalAssets=assets.filter(a => a.status==="Operational").length; const pmDue=assets.filter(a => { if (!a.pm_frequency) return false; if (!a.last_pm_date) return true; const now=new Date(); const last=new Date(a.last_pm_date); return (now.getFullYear()-last.getFullYear())*12+(now.getMonth()-last.getMonth())>=a.pm_frequency; }).length;
    doc.setFillColor(249,115,22); doc.rect(0,0,220,28,"F"); doc.setTextColor(255,255,255); doc.setFontSize(18); doc.setFont("helvetica","bold"); doc.text("FACILITY COMMAND",14,12); doc.setFontSize(10); doc.setFont("helvetica","normal"); doc.text("Industrial Warehouse Management Report",14,20); doc.text(`Generated: ${new Date().toLocaleString("en-GB")}`,14,26);
    doc.setTextColor(0,0,0); doc.setFontSize(13); doc.setFont("helvetica","bold"); doc.text("KPI Summary",14,40);
    doc.autoTable({ startY: 44, head: [["KPI","Value"]], body: [["Total Work Orders",totalWOs],["Completed",completedWOs],["Completion Rate",`${totalWOs>0?Math.round((completedWOs/totalWOs)*100):0}%`],["Overdue",overdueWOs],["Total Assets",assets.length],["Operational",operationalAssets],["Uptime Rate",`${assets.length>0?Math.round((operationalAssets/assets.length)*100):0}%`],["PM Compliance",`${assets.length>0?Math.round(((assets.length-pmDue)/assets.length)*100):0}%`],["Active Vendors",vendors.filter(v => v.status==="Active").length]], headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 } });
    doc.addPage(); doc.setFontSize(13); doc.setFont("helvetica","bold"); doc.text("Work Orders",14,20);
    doc.autoTable({ startY: 24, head: [["Title","Asset","Priority","Status","Vendor","Due"]], body: workOrders.slice(0,50).map(wo => [wo.title,wo.asset,wo.priority,wo.status,wo.vendor||"—",wo.due||"—"]), headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 }, styles: { fontSize: 9 } });
    doc.addPage(); doc.setFontSize(13); doc.setFont("helvetica","bold"); doc.text("Assets",14,20);
    doc.autoTable({ startY: 24, head: [["Code","Name","Category","Site","Status","PM Every","Last PM"]], body: assets.slice(0,50).map(a => [a.asset_code||"—",a.name,a.category||"—",a.location,a.status,a.pm_frequency?`${a.pm_frequency} mo.`:"—",a.last_pm_date?fmtDate(a.last_pm_date):"Never"]), headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 }, styles: { fontSize: 9 } });
    doc.addPage(); doc.setFontSize(13); doc.setFont("helvetica","bold"); doc.text("Vendors",14,20);
    doc.autoTable({ startY: 24, head: [["Name","Specialty","Contact","Phone","Status","Open Orders","Rating"]], body: vendors.map(v => [v.name,v.specialty||"—",v.contact||"—",v.phone||"—",v.status,v.open_orders||0,v.rating>0?v.rating.toFixed(1):"N/A"]), headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 }, styles: { fontSize: 9 } });
    doc.save(`Facility_Report_${TODAY}.pdf`);
  };

  const [reportSite, setReportSite] = useState("All"); const [reportCategory, setReportCategory] = useState("All"); const [sendingReport, setSendingReport] = useState(false); const [reportMsg, setReportMsg] = useState(null);

  const [checklistExecs, setChecklistExecs] = useState([]);
  const [checklistLoading, setChecklistLoading] = useState(true);
  const [checklistSiteFilter, setChecklistSiteFilter] = useState("All");
  const [checklistCategoryFilter, setChecklistCategoryFilter] = useState("All");
  const [checklistMonthFilter, setChecklistMonthFilter] = useState("All");
  const [checklistSubcategoryFilter, setChecklistSubcategoryFilter] = useState("All");
  const [checklistAssetFilter, setChecklistAssetFilter] = useState("All");
  const [viewingExecution, setViewingExecution] = useState(null);

  useEffect(() => { loadChecklistReport(); }, []);
  const loadChecklistReport = async () => {
    setChecklistLoading(true);
    const { data: execs } = await supabase.from("checklist_executions").select("*").order("execution_date", { ascending: false }).limit(300);
    const execIds = (execs||[]).map(e => e.id);
    const [logsRes, usersRes] = await Promise.all([
      execIds.length ? supabase.from("maintenance_logs").select("checklist_execution_id, approval_status, approved_by, approved_at").in("checklist_execution_id", execIds) : Promise.resolve({ data: [] }),
      supabase.from("user_roles").select("name, role"),
    ]);
    const logByExec = {}; (logsRes.data||[]).forEach(l => { logByExec[l.checklist_execution_id] = l; });
    const roleByName = {}; (usersRes.data||[]).forEach(u => { roleByName[u.name] = u.role; });
    const merged = (execs||[]).map(e => {
      const log = logByExec[e.id];
      const asset = assets.find(a => a.id === e.asset_id);
      return {
        ...e,
        site: asset?.location || null,
        category: asset?.category || null,
        subcategory: asset?.subcategory || null,
        approval_status: log?.approval_status || null,
        approved_by: log?.approved_by || null,
        approved_at: log?.approved_at || null,
        approver_role: log?.approved_by ? (roleByName[log.approved_by] || null) : null,
        performer_role: roleByName[e.executed_by] || null,
      };
    });
    setChecklistExecs(merged);
    setChecklistLoading(false);
  };

  const checklistExecsFiltered = checklistExecs
    .filter(e => checklistSiteFilter==="All" || e.site===checklistSiteFilter)
    .filter(e => checklistCategoryFilter==="All" || e.category===checklistCategoryFilter)
    .filter(e => checklistSubcategoryFilter==="All" || e.subcategory===checklistSubcategoryFilter)
    .filter(e => checklistAssetFilter==="All" || e.asset_id===checklistAssetFilter)
    .filter(e => checklistMonthFilter==="All" || `${e.year}-${String(e.month).padStart(2,"0")}`===checklistMonthFilter);
  const checklistMonthOptions = [...new Set(checklistExecs.filter(e => e.year && e.month).map(e => `${e.year}-${String(e.month).padStart(2,"0")}`))].sort().reverse();
  const checklistSubcategoryOptions = [...new Set(checklistExecs.map(e => e.subcategory).filter(Boolean))].sort();
  const checklistAssetOptions = [...new Map(checklistExecs.filter(e => e.asset_id).map(e => [e.asset_id, e.asset_name])).entries()].sort((a,b) => (a[1]||"").localeCompare(b[1]||""));
  const checklistApprovalLabel = (e) => {
    if (!e.approval_status) return t(lang,"pendingApproval");
    if (e.approval_status==="Approved") return `${e.approved_by||"—"}${e.approver_role?` (${e.approver_role})`:""}`;
    if (e.approval_status==="Rejected") return t(lang,"rejected");
    return t(lang,"pendingApproval");
  };

  const exportChecklistPDF = () => {
    applyPlugin(jsPDF);
    const doc = new jsPDF();
    doc.setFillColor(249,115,22); doc.rect(0,0,220,28,"F"); doc.setTextColor(255,255,255); doc.setFontSize(18); doc.setFont("helvetica","bold"); doc.text("FACILITY COMMAND",14,12); doc.setFontSize(10); doc.setFont("helvetica","normal"); doc.text("CIL Checklist Compliance Report",14,20); doc.text(`Generated: ${new Date().toLocaleString("en-GB")}${checklistSiteFilter!=="All"?` · Site: ${checklistSiteFilter}`:""}${checklistCategoryFilter!=="All"?` · Category: ${checklistCategoryFilter}`:""}${checklistSubcategoryFilter!=="All"?` · Subcategory: ${checklistSubcategoryFilter}`:""}${checklistAssetFilter!=="All"?` · Asset: ${checklistAssetOptions.find(([id])=>id===checklistAssetFilter)?.[1]||""}`:""}${checklistMonthFilter!=="All"?` · Month: ${checklistMonthFilter}`:""}`,14,26);
    doc.setTextColor(0,0,0);
    doc.autoTable({
      startY: 34,
      head: [["Asset","Site","Timestamp","Status","Performed By","Approved By (Role)"]],
      body: checklistExecsFiltered.map(e => [e.asset_name||"—", e.site||"—", fmtDateTime(e.created_at||e.execution_date), e.status||"—", e.executed_by||"—", checklistApprovalLabel(e)]),
      headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 }, styles: { fontSize: 8 },
    });
    doc.save(`Checklist_Compliance_${TODAY}.pdf`);
  };

  const [ticketsReport, setTicketsReport] = useState([]);
  const [ticketsReportLoading, setTicketsReportLoading] = useState(true);
  const [ticketSiteFilter, setTicketSiteFilter] = useState("All");
  const [ticketDeptFilter, setTicketDeptFilter] = useState("All");
  const [ticketStatusFilter, setTicketStatusFilter] = useState("Active");
  const [ticketMonthFilter, setTicketMonthFilter] = useState("All");

  useEffect(() => { loadTicketsReport(); }, []);
  const loadTicketsReport = async () => {
    setTicketsReportLoading(true);
    const { data } = await supabase.from("tickets").select("*").order("requested_at", { ascending: false }).limit(300);
    setTicketsReport(data||[]);
    setTicketsReportLoading(false);
  };

  const ticketDeptOptions = [...new Set(ticketsReport.flatMap(tk => tk.departments||[]))].sort();
  const ticketMonthOptions = [...new Set(ticketsReport.map(tk => (tk.requested_at||"").slice(0,7)).filter(Boolean))].sort().reverse();
  const ticketsReportFiltered = ticketsReport
    .filter(tk => ticketSiteFilter==="All" || tk.site===ticketSiteFilter)
    .filter(tk => ticketDeptFilter==="All" || (tk.departments||[]).includes(ticketDeptFilter))
    .filter(tk => ticketStatusFilter==="All" ? true : ticketStatusFilter==="Active" ? !ARCHIVED_TICKET_STATUSES.includes(tk.status) : ticketStatusFilter==="Archived" ? ARCHIVED_TICKET_STATUSES.includes(tk.status) : tk.status===ticketStatusFilter)
    .filter(tk => ticketMonthFilter==="All" || (tk.requested_at||"").slice(0,7)===ticketMonthFilter);

  const exportTicketsReportPDF = () => {
    applyPlugin(jsPDF);
    const doc = new jsPDF();
    doc.setFillColor(249,115,22); doc.rect(0,0,220,28,"F"); doc.setTextColor(255,255,255); doc.setFontSize(18); doc.setFont("helvetica","bold"); doc.text("FACILITY COMMAND",14,12); doc.setFontSize(10); doc.setFont("helvetica","normal"); doc.text("Tickets Report",14,20); doc.text(`Generated: ${new Date().toLocaleString("en-GB")}${ticketSiteFilter!=="All"?` · Site: ${ticketSiteFilter}`:""}${ticketDeptFilter!=="All"?` · Dept: ${ticketDeptFilter}`:""}${ticketStatusFilter!=="All"?` · Status: ${ticketStatusFilter}`:""}${ticketMonthFilter!=="All"?` · Month: ${ticketMonthFilter}`:""}`,14,26);
    doc.setTextColor(0,0,0);
    doc.autoTable({
      startY: 34,
      head: [["Title","Site","Category","Priority","Status","Requested By","Assignee","Date"]],
      body: ticketsReportFiltered.map(tk => [tk.title||"—", tk.site||"—", tk.category||"—", tk.priority||"—", tk.status||"—", tk.requested_by||"—", tk.assignee||"—", tk.requested_at?fmtDate(tk.requested_at):"—"]),
      headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 }, styles: { fontSize: 8 },
    });
    doc.save(`Tickets_Report_${TODAY}.pdf`);
  };

  const assetOf = (name) => assets.find(a => a.name === name);
  const matchesFilter = (site, category) => (reportSite==="All"||site===reportSite) && (reportCategory==="All"||category===reportCategory);
  const isFiltered = reportSite!=="All" || reportCategory!=="All";

  const [period, setPeriod] = useState("month"); const [breakdowns, setBreakdowns] = useState([]); const [logs, setLogs] = useState([]); const [loading, setLoading] = useState(true);
  useEffect(() => { loadData(); }, [period]);
  const loadData = async () => {
    setLoading(true);
    const now=new Date(); let fromDate;
    if (period==="month") fromDate=new Date(now.getFullYear(),now.getMonth(),1);
    else if (period==="quarter") fromDate=new Date(now.getFullYear(),now.getMonth()-3,1);
    else if (period==="half") fromDate=new Date(now.getFullYear(),now.getMonth()-6,1);
    else fromDate=new Date(2000,0,1);
    const fromStr=fromDate.toISOString();
    const [bRes,lRes]=await Promise.all([supabase.from("breakdown_reports").select("*").gte("reported_at",fromStr),supabase.from("maintenance_logs").select("*").gte("start_date",fromStr.split("T")[0])]);
    setBreakdowns(bRes.data||[]); setLogs(lRes.data||[]); setLoading(false);
  };

  // Everything below is derived from the *filtered* view (site/category selects above) so the
  // on-screen dashboard, exports, and emailed report all show exactly the same numbers.
  const fAssets = assets.filter(a => matchesFilter(a.location, a.category));
  const fWorkOrders = workOrders.filter(w => { const a = assetOf(w.asset); return matchesFilter(a?.location, a?.category||w.category); });
  const fIssues = (issues||[]).filter(i => matchesFilter(i.site, assetOf(i.asset_name)?.category));
  const fBreakdowns = breakdowns.filter(b => matchesFilter(b.site, assetOf(b.asset_name)?.category));
  const fLogs = logs.filter(l => { const a = assetOf(l.asset_name); return matchesFilter(a?.location, a?.category); });

  const sendFilteredReport = async () => {
    setSendingReport(true); setReportMsg(null);
    try {
      applyPlugin(jsPDF);
      const doc = new jsPDF();
      doc.setFillColor(249,115,22); doc.rect(0,0,220,28,"F"); doc.setTextColor(255,255,255); doc.setFontSize(18); doc.setFont("helvetica","bold"); doc.text("FACILITY COMMAND",14,12); doc.setFontSize(10); doc.setFont("helvetica","normal"); doc.text(`Filtered Report — Site: ${reportSite} · Category: ${reportCategory}`,14,20); doc.text(`Generated: ${new Date().toLocaleString("en-GB")}`,14,26);
      doc.setTextColor(0,0,0); doc.setFontSize(13); doc.setFont("helvetica","bold"); doc.text("Work Orders",14,40);
      doc.autoTable({ startY: 44, head: [["Title","Asset","Priority","Status","Vendor","Due"]], body: fWorkOrders.slice(0,80).map(wo => [wo.title,wo.asset,wo.priority,wo.status,wo.vendor||"—",wo.due||"—"]), headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 }, styles: { fontSize: 9 } });
      doc.addPage(); doc.setFontSize(13); doc.setFont("helvetica","bold"); doc.text("Assets",14,20);
      doc.autoTable({ startY: 24, head: [["Code","Name","Category","Site","Status"]], body: fAssets.slice(0,80).map(a => [a.asset_code||"—",a.name,a.category||"—",a.location,a.status]), headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 }, styles: { fontSize: 9 } });

      const dataUri = doc.output("datauristring");
      const base64 = dataUri.split(",")[1];
      const filename = `Facility_Report_${reportSite}_${reportCategory}_${TODAY}.pdf`.replace(/\s+/g,"_");

      const { data: recipients } = await supabase.from("user_roles").select("name,email,role,supervised_sites,supervised_categories").in("role", ["supervisor","engineer","admin"]);
      const to = [...new Set((recipients||[]).filter(r => r.email
        && (!r.supervised_sites || reportSite==="All" || r.supervised_sites.includes(reportSite))
        && (!r.supervised_categories || reportCategory==="All" || r.supervised_categories.includes(reportCategory))
      ).map(r => r.email))];

      if (to.length===0) { setReportMsg({ ok: false, text: t(lang,"noRecipientsFound") }); setSendingReport(false); return; }

      const res = await fetch("https://evwsdzqgvrwbjusjmrdc.supabase.co/functions/v1/send-report", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}` },
        body: JSON.stringify({ to, subject: `Facility Command Report — ${reportSite} / ${reportCategory}`, filename, base64, mimeType: "application/pdf", message: `Filtered report for Site: ${reportSite}, Category: ${reportCategory}.` }),
      });
      if (!res.ok) { setReportMsg({ ok: false, text: t(lang,"reportSendFailed") }); }
      else { setReportMsg({ ok: true, text: `${t(lang,"reportSentTo")} ${to.length}` }); }
    } catch (e) {
      setReportMsg({ ok: false, text: t(lang,"reportSendFailed") });
    }
    setSendingReport(false);
  };

  const totalWOs=fWorkOrders.length; const completedWOs=fWorkOrders.filter(w => w.status==="Completed").length; const overdueWOs=fWorkOrders.filter(w => w.due&&w.due<=TODAY&&w.status!=="Completed").length; const completionRate=totalWOs>0?Math.round((completedWOs/totalWOs)*100):0;
  const woByStatus=[{label:t(lang,"open"),count:fWorkOrders.filter(w => w.status==="Open").length,color:C.accent},{label:"In Progress",count:fWorkOrders.filter(w => w.status==="In Progress").length,color:C.blue},{label:"Pending",count:fWorkOrders.filter(w => w.status==="Pending").length,color:C.yellow},{label:t(lang,"completed"),count:completedWOs,color:C.green}];
  const totalAssets=fAssets.length; const operationalAssets=fAssets.filter(a => a.status==="Operational").length; const downtimeAssets=fAssets.filter(a => a.status==="Under Maintenance").length; const degradedAssets=fAssets.filter(a => a.status==="Degraded").length; const uptimeRate=totalAssets>0?Math.round((operationalAssets/totalAssets)*100):0; const totalDowntimeMins=fBreakdowns.filter(b => b.downtime_hours).reduce((s,b) => s+(b.downtime_hours||0),0);
  const pmDue=fAssets.filter(a => { if (!a.pm_frequency) return false; if (!a.last_pm_date) return true; const now=new Date(); const last=new Date(a.last_pm_date); return (now.getFullYear()-last.getFullYear())*12+(now.getMonth()-last.getMonth())>=a.pm_frequency; }).length; const pmCompliance=totalAssets>0?Math.round(((totalAssets-pmDue)/totalAssets)*100):0; const pmLogs=fLogs.filter(l => l.log_type==="Preventive Maintenance").length; const correctiveLogs=fLogs.filter(l => l.log_type==="Corrective Repair").length;
  const missedPMWOs = fWorkOrders.filter(w => w.status==="Missed" && w.pm_month);

  // Risk assessment — combines PM lateness, breakdown frequency, downtime, and current
  // status into one score per asset, so the assets most likely to fail next surface first.
  const monthsOverdue = (a) => {
    if (!a.pm_frequency) return null;
    if (!a.last_pm_date) return Infinity;
    const now = new Date(); const last = new Date(a.last_pm_date);
    return (now.getFullYear()-last.getFullYear())*12 + (now.getMonth()-last.getMonth()) - a.pm_frequency;
  };
  const pmRiskScore = (a) => { const mo = monthsOverdue(a); if (mo===null) return 0; if (mo===Infinity) return 4; if (mo<=0) return 0; if (mo<=1) return 1; if (mo<=3) return 2; return 3; };
  const breakdownRiskScore = (n) => n===0?0:n<=1?1:n<=3?2:3;
  const downtimeRiskScore = (hrs) => hrs<8?0:hrs<24?1:hrs<72?2:3;
  const statusRiskScore = (status) => status==="Under Maintenance"?2:status==="Degraded"?1:0;
  const riskLevelOf = (score) => score>=8?"Critical":score>=5?"High":score>=2?"Medium":"Low";
  const riskColorOf = (level) => level==="Critical"?C.red:level==="High"?C.accent:level==="Medium"?C.yellow:C.green;

  const [riskLevelFilter, setRiskLevelFilter] = useState("All");
  const riskRows = fAssets.map(a => {
    const assetBreakdowns = fBreakdowns.filter(b => (a.id && b.asset_id===a.id) || b.asset_name===a.name);
    const breakdownCount = assetBreakdowns.length;
    const downtimeHrs = assetBreakdowns.reduce((s,b) => s+(b.downtime_hours||0), 0);
    const mo = monthsOverdue(a);
    const score = pmRiskScore(a) + breakdownRiskScore(breakdownCount) + downtimeRiskScore(downtimeHrs) + statusRiskScore(a.status);
    return { asset: a, monthsOverdue: mo, breakdownCount, downtimeHrs, score, level: riskLevelOf(score) };
  }).sort((x,y) => y.score-x.score);
  const riskRowsFiltered = riskRows.filter(r => riskLevelFilter==="All" || r.level===riskLevelFilter);
  const riskCounts = { Critical: riskRows.filter(r => r.level==="Critical").length, High: riskRows.filter(r => r.level==="High").length, Medium: riskRows.filter(r => r.level==="Medium").length, Low: riskRows.filter(r => r.level==="Low").length };

  const exportRiskAssessmentPDF = () => {
    applyPlugin(jsPDF);
    const doc = new jsPDF();
    doc.setFillColor(249,115,22); doc.rect(0,0,220,28,"F"); doc.setTextColor(255,255,255); doc.setFontSize(18); doc.setFont("helvetica","bold"); doc.text("FACILITY COMMAND",14,12); doc.setFontSize(10); doc.setFont("helvetica","normal"); doc.text("Asset Risk Assessment",14,20); doc.text(`Generated: ${new Date().toLocaleString("en-GB")}${riskLevelFilter!=="All"?` · Risk: ${riskLevelFilter}`:""}`,14,26);
    doc.setTextColor(0,0,0);
    doc.autoTable({
      startY: 34,
      head: [["Asset","Site","Category","Status","PM Overdue","Breakdowns","Downtime","Risk Score","Risk Level"]],
      body: riskRowsFiltered.map(r => [r.asset.name, r.asset.location||"—", r.asset.category||"—", r.asset.status||"—", r.monthsOverdue===null?"No PM plan":r.monthsOverdue===Infinity?"Never serviced":r.monthsOverdue>0?`${r.monthsOverdue} mo.`:"On schedule", r.breakdownCount, formatDowntime(r.downtimeHrs*60), r.score, r.level]),
      headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 }, styles: { fontSize: 8 },
    });
    doc.save(`Asset_Risk_Assessment_${TODAY}.pdf`);
  };
  const activeVendors=vendors.filter(v => v.status==="Active").length; const vendorWOs=vendors.map(v => ({ name: v.name, open: fWorkOrders.filter(w => w.vendor===v.name&&w.status!=="Completed").length, completed: fWorkOrders.filter(w => w.vendor===v.name&&w.status==="Completed").length, rating: v.rating })).filter(v => v.open+v.completed>0).sort((a,b) => (b.open+b.completed)-(a.open+a.completed));
  const totalBreakdowns=fBreakdowns.length; const resolvedBreakdowns=fBreakdowns.filter(b => b.status==="Resolved").length; const avgDowntime=resolvedBreakdowns>0?Math.round(fBreakdowns.filter(b => b.downtime_hours).reduce((s,b) => s+(b.downtime_hours||0),0)/resolvedBreakdowns):0;
  const totalIssues=fIssues.length; const resolvedIssues=fIssues.filter(i => i.status==="Resolved").length; const openIssues=fIssues.filter(i => i.status==="Open").length;
  const siteData=[...new Set(fAssets.map(a => a.location).filter(Boolean))].sort().map(site => ({ site, total: fAssets.filter(a => a.location===site).length, down: fAssets.filter(a => a.location===site&&a.status==="Under Maintenance").length })).filter(s => s.total>0);

  const KpiCard = ({ icon, label, value, sub, color, percent }) => (
    <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 20, borderLeft: `4px solid ${color}` }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
        <div><div style={{ fontSize: 12, color: C.muted, textTransform: "uppercase", letterSpacing: "0.07em", marginBottom: 8 }}>{icon} {label}</div><div style={{ fontSize: 32, fontWeight: 800, color: C.text, fontFamily: "monospace" }}>{value}</div>{sub && <div style={{ fontSize: 12, color: C.subtle, marginTop: 4 }}>{sub}</div>}</div>
        {percent!==undefined && <div style={{ textAlign: "center" }}><div style={{ fontSize: 22, fontWeight: 800, color, fontFamily: "monospace" }}>{percent}%</div><div style={{ fontSize: 10, color: C.muted }}>rate</div></div>}
      </div>
      {percent!==undefined && <div style={{ marginTop: 12, background: C.border, borderRadius: 4, height: 6 }}><div style={{ background: color, width: `${percent}%`, height: 6, borderRadius: 4, transition: "width 0.6s" }} /></div>}
    </div>
  );

  const BarChart = ({ data, valueKey, labelKey, colorKey, title }) => {
    const max=Math.max(...data.map(d => d[valueKey]),1);
    return (
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 20 }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: C.text, marginBottom: 16 }}>{title}</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {data.map((d,i) => (
            <div key={i}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 4 }}><span style={{ color: C.subtle }}>{d[labelKey]}</span><span style={{ color: d[colorKey]||C.accent, fontWeight: 700 }}>{d[valueKey]}</span></div>
              <div style={{ background: C.border, borderRadius: 4, height: 8 }}><div style={{ background: d[colorKey]||C.accent, width: `${(d[valueKey]/max)*100}%`, height: 8, borderRadius: 4, transition: "width 0.6s" }} /></div>
            </div>
          ))}
        </div>
      </div>
    );
  };

  const periodLabels = { month: t(lang,"thisMonth"), quarter: t(lang,"threeMonths"), half: t(lang,"sixMonths"), all: t(lang,"allTime") };

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 24, flexWrap: "wrap", gap: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <div style={{ fontSize: 18, fontWeight: 700, color: C.text }}>{t(lang,"reportsKPI")}</div>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={exportToExcel} style={{ background: C.green+"22", color: C.green, border: `1px solid ${C.green}44`, borderRadius: 6, padding: "8px 16px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>{t(lang,"exportExcel")}</button>
            <button onClick={exportToPDF} style={{ background: C.red+"22", color: C.red, border: `1px solid ${C.red}44`, borderRadius: 6, padding: "8px 16px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>{t(lang,"exportPDF")}</button>
          </div>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          {["month","quarter","half","all"].map(val => <button key={val} onClick={() => setPeriod(val)} style={{ background: period===val?C.accent:C.card, color: period===val?"#fff":C.muted, border: `1px solid ${period===val?C.accent:C.border}`, borderRadius: 6, padding: "6px 14px", fontSize: 12, cursor: "pointer", fontWeight: 600 }}>{periodLabels[val]}</button>)}
        </div>
      </div>

      <div style={{ background: C.card, border: `1px solid ${isFiltered?C.accent+"66":C.border}`, borderRadius: 10, padding: 16, marginBottom: 24, display: "flex", flexWrap: "wrap", gap: 10, alignItems: "flex-end" }}>
        <div style={{ fontSize: 12, color: C.muted, alignSelf: "center", marginRight: 4 }}>🔎 {t(lang,"filterDashboard")}</div>
        <div>
          <div style={{ fontSize: 12, color: C.muted, marginBottom: 4 }}>{t(lang,"fromSite")}</div>
          <select value={reportSite} onChange={e => setReportSite(e.target.value)} style={{ background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 13 }}>
            <option value="All">{t(lang,"all")||"All"}</option>
            {(sites||[]).filter(s => s !== "— Select Site —").map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        <div>
          <div style={{ fontSize: 12, color: C.muted, marginBottom: 4 }}>{t(lang,"category")}</div>
          <select value={reportCategory} onChange={e => setReportCategory(e.target.value)} style={{ background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 13 }}>
            <option value="All">{t(lang,"all")||"All"}</option>
            {WO_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        {isFiltered && <button onClick={() => { setReportSite("All"); setReportCategory("All"); }} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 12px", color: C.muted, cursor: "pointer", fontSize: 12 }}>✕ {t(lang,"clearFilter")}</button>}
        <button onClick={sendFilteredReport} disabled={sendingReport} style={{ background: C.blue+"22", color: C.blue, border: `1px solid ${C.blue}44`, borderRadius: 6, padding: "8px 16px", fontSize: 13, fontWeight: 700, cursor: sendingReport?"default":"pointer" }}>
          {sendingReport ? t(lang,"sending") : `✉️ ${t(lang,"emailFilteredReport")}`}
        </button>
        {reportMsg && <div style={{ fontSize: 12, fontWeight: 600, color: reportMsg.ok?C.green:C.red }}>{reportMsg.text}</div>}
      </div>

      {/* Checklist compliance report */}
      {viewingExecution && <ChecklistExecutionDetail execution={viewingExecution} onClose={() => setViewingExecution(null)} lang={lang} />}
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 16, marginBottom: 24 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: C.text }}>✅ {t(lang,"checklistComplianceReport")}</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <select value={checklistSiteFilter} onChange={e => setChecklistSiteFilter(e.target.value)} style={{ background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 12 }}>
              <option value="All">{t(lang,"all")} {t(lang,"site")}</option>
              {(sites||[]).filter(s => s !== "— Select Site —").map(s => <option key={s} value={s}>{s}</option>)}
            </select>
            <select value={checklistCategoryFilter} onChange={e => setChecklistCategoryFilter(e.target.value)} style={{ background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 12 }}>
              <option value="All">{t(lang,"all")} {t(lang,"category")}</option>
              {WO_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
            <select value={checklistSubcategoryFilter} onChange={e => setChecklistSubcategoryFilter(e.target.value)} style={{ background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 12 }}>
              <option value="All">{t(lang,"all")} {t(lang,"subcategory")}</option>
              {checklistSubcategoryOptions.map(sc => <option key={sc} value={sc}>{sc}</option>)}
            </select>
            <select value={checklistAssetFilter} onChange={e => setChecklistAssetFilter(e.target.value)} style={{ background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 12 }}>
              <option value="All">{t(lang,"all")} {t(lang,"asset")}</option>
              {checklistAssetOptions.map(([id,name]) => <option key={id} value={id}>{name}</option>)}
            </select>
            <select value={checklistMonthFilter} onChange={e => setChecklistMonthFilter(e.target.value)} style={{ background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 12 }}>
              <option value="All">{t(lang,"all")} {t(lang,"month")}</option>
              {checklistMonthOptions.map(m => <option key={m} value={m}>{new Date(`${m}-01T00:00:00`).toLocaleDateString("en-GB",{month:"long",year:"numeric"})}</option>)}
            </select>
            <button onClick={exportChecklistPDF} disabled={checklistLoading || checklistExecsFiltered.length===0} style={{ background: C.red+"22", color: C.red, border: `1px solid ${C.red}44`, borderRadius: 6, padding: "8px 16px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>📄 {t(lang,"exportPDF")}</button>
          </div>
        </div>
        {checklistLoading ? <Spinner lang={lang} /> : checklistExecsFiltered.length===0 ? (
          <div style={{ textAlign: "center", padding: 24, color: C.muted, fontSize: 13 }}>{t(lang,"noChecklistsFound")}</div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
                {[t(lang,"assetName"),t(lang,"site"),t(lang,"date"),t(lang,"status"),t(lang,"performedBy"),t(lang,"approvedBy"),""].map(h => <th key={h} style={{ textAlign: "left", padding: "8px 10px", fontSize: 10, color: C.muted, fontWeight: 600, textTransform: "uppercase" }}>{h}</th>)}
              </tr></thead>
              <tbody>
                {checklistExecsFiltered.slice(0,100).map((e,i) => (
                  <tr key={e.id} style={{ borderBottom: `1px solid ${C.border}22`, background: i%2===0?"transparent":C.surface+"44" }}>
                    <td style={{ padding: "8px 10px", color: C.text, fontWeight: 600 }}>{e.asset_name||"—"}</td>
                    <td style={{ padding: "8px 10px", color: C.subtle }}>{e.site||"—"}</td>
                    <td style={{ padding: "8px 10px", color: C.subtle }}>{fmtDateTime(e.created_at||e.execution_date)}</td>
                    <td style={{ padding: "8px 10px" }}><Badge label={e.status||"—"} color={e.status==="Completed"?C.green:C.yellow} /></td>
                    <td style={{ padding: "8px 10px", color: C.subtle }}>{e.executed_by||"—"}</td>
                    <td style={{ padding: "8px 10px", color: e.approval_status==="Approved"?C.green:C.muted }}>{checklistApprovalLabel(e)}</td>
                    <td style={{ padding: "8px 10px" }}><button onClick={() => setViewingExecution(e)} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.accent, cursor: "pointer", fontSize: 11, padding: "4px 8px" }}>{t(lang,"view")}</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Tickets report */}
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 16, marginBottom: 24 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: C.text }}>🎫 {t(lang,"ticketsReport")}</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <select value={ticketSiteFilter} onChange={e => setTicketSiteFilter(e.target.value)} style={{ background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 12 }}>
              <option value="All">{t(lang,"all")} {t(lang,"site")}</option>
              {(sites||[]).filter(s => s !== "— Select Site —").map(s => <option key={s} value={s}>{s}</option>)}
            </select>
            {ticketDeptOptions.length>0 && (
              <select value={ticketDeptFilter} onChange={e => setTicketDeptFilter(e.target.value)} style={{ background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 12 }}>
                <option value="All">{t(lang,"all")} {t(lang,"departments")}</option>
                {ticketDeptOptions.map(d => <option key={d} value={d}>{d}</option>)}
              </select>
            )}
            <select value={ticketStatusFilter} onChange={e => setTicketStatusFilter(e.target.value)} style={{ background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 12 }}>
              <option value="Active">{t(lang,"activeFilter")}</option>
              <option value="Archived">{t(lang,"archived")}</option>
              <option value="All">{t(lang,"all")}</option>
              {TICKET_STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
            <select value={ticketMonthFilter} onChange={e => setTicketMonthFilter(e.target.value)} style={{ background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 12 }}>
              <option value="All">{t(lang,"all")} {t(lang,"month")}</option>
              {ticketMonthOptions.map(m => <option key={m} value={m}>{new Date(`${m}-01T00:00:00`).toLocaleDateString("en-GB",{month:"long",year:"numeric"})}</option>)}
            </select>
            <button onClick={exportTicketsReportPDF} disabled={ticketsReportLoading || ticketsReportFiltered.length===0} style={{ background: C.red+"22", color: C.red, border: `1px solid ${C.red}44`, borderRadius: 6, padding: "8px 16px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>📄 {t(lang,"exportPDF")}</button>
          </div>
        </div>
        {ticketsReportLoading ? <Spinner lang={lang} /> : ticketsReportFiltered.length===0 ? (
          <div style={{ textAlign: "center", padding: 24, color: C.muted, fontSize: 13 }}>{t(lang,"noTicketsFound")}</div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
                {[t(lang,"title"),t(lang,"site"),t(lang,"category"),t(lang,"priority"),t(lang,"status"),t(lang,"assignee"),t(lang,"date")].map(h => <th key={h} style={{ textAlign: "left", padding: "8px 10px", fontSize: 10, color: C.muted, fontWeight: 600, textTransform: "uppercase" }}>{h}</th>)}
              </tr></thead>
              <tbody>
                {ticketsReportFiltered.slice(0,100).map((tk,i) => (
                  <tr key={tk.id} style={{ borderBottom: `1px solid ${C.border}22`, background: i%2===0?"transparent":C.surface+"44" }}>
                    <td style={{ padding: "8px 10px", color: C.text, fontWeight: 600 }}>{tk.title||"—"}</td>
                    <td style={{ padding: "8px 10px", color: C.subtle }}>{tk.site||"—"}</td>
                    <td style={{ padding: "8px 10px", color: C.subtle }}>{tk.category||"—"}</td>
                    <td style={{ padding: "8px 10px" }}><Badge label={tk.priority||"—"} color={SEVERITY_COLORS[tk.priority]||C.muted} /></td>
                    <td style={{ padding: "8px 10px" }}><Badge label={tk.status||"—"} color={statusColor(tk.status)} /></td>
                    <td style={{ padding: "8px 10px", color: C.subtle }}>{tk.assignee||"—"}</td>
                    <td style={{ padding: "8px 10px", color: C.subtle }}>{tk.requested_at?fmtDate(tk.requested_at):"—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {loading ? <Spinner lang={lang} /> : (
        <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
          <div>
            <div style={{ fontSize: 13, color: C.muted, textTransform: "uppercase", letterSpacing: "0.07em", fontWeight: 600, marginBottom: 14 }}>{t(lang,"workOrdersSection")}</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 14, marginBottom: 16 }}>
              <KpiCard icon="📋" label={t(lang,"openWorkOrders")} value={totalWOs} sub={`${overdueWOs} ${t(lang,"overdue")}`} color={C.accent} percent={completionRate} />
              <KpiCard icon="✅" label={t(lang,"completed")} value={completedWOs} color={C.green} />
              <KpiCard icon="⚠️" label={t(lang,"overdue")} value={overdueWOs} color={C.red} />
              <KpiCard icon="⏳" label="In Progress" value={fWorkOrders.filter(w => w.status==="In Progress").length} color={C.blue} />
            </div>
            <BarChart title={t(lang,"workOrdersSection")} data={woByStatus} labelKey="label" valueKey="count" colorKey="color" />
          </div>
          <div>
            <div style={{ fontSize: 13, color: C.muted, textTransform: "uppercase", letterSpacing: "0.07em", fontWeight: 600, marginBottom: 14 }}>{t(lang,"assetPerformance")}</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 14, marginBottom: 16 }}>
              <KpiCard icon="✅" label={t(lang,"operationalAssets")} value={`${operationalAssets}/${totalAssets}`} color={C.green} percent={uptimeRate} />
              <KpiCard icon="🚨" label={t(lang,"assetsDown")} value={downtimeAssets} color={C.red} />
              <KpiCard icon="⚠️" label={t(lang,"degradedStatus")} value={degradedAssets} color={C.yellow} />
              <KpiCard icon="⏱" label={t(lang,"totalDowntime")} value={formatDowntime(totalDowntimeMins)} color={C.purple} />
            </div>
            <BarChart title={t(lang,"assetsBySite")} data={siteData.map(s => ({ label: s.site, count: s.total, color: s.down>0?C.accent:C.green }))} labelKey="label" valueKey="count" colorKey="color" />
          </div>
          <div>
            <div style={{ fontSize: 13, color: C.muted, textTransform: "uppercase", letterSpacing: "0.07em", fontWeight: 600, marginBottom: 14 }}>{t(lang,"pmSection")}</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 14 }}>
              <KpiCard icon="📊" label={t(lang,"pmDueMonth")} value={`${totalAssets-pmDue}/${totalAssets}`} color={C.green} percent={pmCompliance} />
              <KpiCard icon="⚠️" label={t(lang,"overdue")} value={pmDue} color={C.red} />
              <KpiCard icon="🔧" label={t(lang,"pmSection")} value={pmLogs} color={C.blue} />
              <KpiCard icon="🔨" label="Corrective" value={correctiveLogs} color={C.accent} />
              <KpiCard icon="🚫" label={t(lang,"missedPMThisMonth")} value={missedPMWOs.length} color={C.red} />
            </div>
            {missedPMWOs.length>0 && (
              <div style={{ background: C.card, border: `1px solid ${C.red}44`, borderRadius: 10, padding: 16, marginTop: 16 }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: C.red, marginBottom: 10, textTransform: "uppercase" }}>🚫 {t(lang,"missedPM")}</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {missedPMWOs.slice(0,50).map(w => (
                    <div key={w.id} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: C.subtle, padding: "6px 0", borderBottom: `1px solid ${C.border}22` }}>
                      <span>{w.asset||"—"} · {w.site||"—"}</span>
                      <span style={{ color: C.muted }}>{w.pm_month} · {t(lang,"due")}: {w.due?fmtDate(w.due):"—"}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
          <div>
            <div style={{ fontSize: 13, color: C.muted, textTransform: "uppercase", letterSpacing: "0.07em", fontWeight: 600, marginBottom: 14 }}>{t(lang,"breakdownAnalysis")}</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 14, marginBottom: 16 }}>
              <KpiCard icon="🚨" label={t(lang,"openBreakdowns")} value={totalBreakdowns} color={C.red} />
              <KpiCard icon="✅" label={t(lang,"resolved")} value={resolvedBreakdowns} color={C.green} percent={totalBreakdowns>0?Math.round((resolvedBreakdowns/totalBreakdowns)*100):0} />
              <KpiCard icon="⏱" label={t(lang,"totalDowntime")} value={formatDowntime(avgDowntime)} color={C.yellow} />
              <KpiCard icon="🔓" label={t(lang,"openBreakdowns")} value={totalBreakdowns-resolvedBreakdowns} color={C.accent} />
            </div>
            <div style={{ fontSize: 13, color: C.muted, textTransform: "uppercase", letterSpacing: "0.07em", fontWeight: 600, marginBottom: 14, marginTop: 16 }}>⚠️ {t(lang,"issues")}</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 14, marginBottom: 16 }}>
              <KpiCard icon="⚠️" label={t(lang,"openIssues")} value={openIssues} color={C.yellow} />
              <KpiCard icon="✅" label={t(lang,"resolved")} value={resolvedIssues} color={C.green} percent={totalIssues>0?Math.round((resolvedIssues/totalIssues)*100):0} />
              <KpiCard icon="📋" label={t(lang,"allIssues")} value={totalIssues} color={C.blue} />
              <KpiCard icon="👁" label={t(lang,"acknowledged")} value={fIssues.filter(i=>i.status==="Acknowledged").length} color={C.purple} />
            </div>
            {fBreakdowns.length>0 && <BarChart title={t(lang,"breakdownAnalysis")} data={[...new Set(fBreakdowns.map(b => b.site).filter(Boolean))].sort().map(site => ({ label: site, count: fBreakdowns.filter(b => b.site===site).length, color: C.red })).filter(s => s.count>0)} labelKey="label" valueKey="count" colorKey="color" />}
          </div>
          <div>
            <div style={{ fontSize: 13, color: C.muted, textTransform: "uppercase", letterSpacing: "0.07em", fontWeight: 600, marginBottom: 14 }}>{t(lang,"vendorPerformance")}</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 14, marginBottom: 16 }}>
              <KpiCard icon="🤝" label={t(lang,"activeVendors")} value={activeVendors} color={C.blue} />
              <KpiCard icon="🔓" label={t(lang,"openOrders")} value={vendors.reduce((s,v) => s+(v.open_orders||0),0)} color={C.accent} />
            </div>
            {vendorWOs.length>0 && (
              <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 20 }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: C.text, marginBottom: 16 }}>{t(lang,"vendorPerformance")}</div>
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse" }}>
                    <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
                      {[t(lang,"vendors"),t(lang,"open"),t(lang,"completed"),"Total",t(lang,"rating")].map(h => <th key={h} style={{ textAlign: "left", padding: "8px 12px", fontSize: 11, color: C.muted, textTransform: "uppercase", fontWeight: 600 }}>{h}</th>)}
                    </tr></thead>
                    <tbody>
                      {vendorWOs.map((v,i) => (
                        <tr key={i} style={{ borderBottom: `1px solid ${C.border}22` }}>
                          <td style={{ padding: "10px 12px", fontSize: 13, color: C.text, fontWeight: 600 }}>{v.name}</td>
                          <td style={{ padding: "10px 12px" }}><Badge label={String(v.open)} color={v.open>0?C.accent:C.muted} /></td>
                          <td style={{ padding: "10px 12px" }}><Badge label={String(v.completed)} color={C.green} /></td>
                          <td style={{ padding: "10px 12px", fontSize: 13, color: C.text, fontWeight: 700 }}>{v.open+v.completed}</td>
                          <td style={{ padding: "10px 12px", fontSize: 13, color: C.yellow, fontWeight: 700 }}>{v.rating>0?`★ ${Number(v.rating).toFixed(1)}`:"N/A"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 14 }}>
              <div style={{ fontSize: 13, color: C.muted, textTransform: "uppercase", letterSpacing: "0.07em", fontWeight: 600 }}>🎯 {t(lang,"riskAssessment")}</div>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <select value={riskLevelFilter} onChange={e => setRiskLevelFilter(e.target.value)} style={{ background: C.card, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 12 }}>
                  <option value="All">{t(lang,"all")} {t(lang,"riskLevel")}</option>
                  {["Critical","High","Medium","Low"].map(l => <option key={l} value={l}>{l}</option>)}
                </select>
                <button onClick={exportRiskAssessmentPDF} disabled={riskRowsFiltered.length===0} style={{ background: C.red+"22", color: C.red, border: `1px solid ${C.red}44`, borderRadius: 6, padding: "8px 16px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>📄 {t(lang,"exportPDF")}</button>
              </div>
            </div>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 14, lineHeight: 1.6 }}>{t(lang,"riskAssessmentHint")}</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 14, marginBottom: 16 }}>
              <KpiCard icon="🔴" label="Critical" value={riskCounts.Critical} color={C.red} />
              <KpiCard icon="🟠" label="High" value={riskCounts.High} color={C.accent} />
              <KpiCard icon="🟡" label="Medium" value={riskCounts.Medium} color={C.yellow} />
              <KpiCard icon="🟢" label="Low" value={riskCounts.Low} color={C.green} />
            </div>
            {riskRowsFiltered.length===0 ? (
              <div style={{ textAlign: "center", padding: 24, color: C.muted, fontSize: 13, background: C.card, border: `1px solid ${C.border}`, borderRadius: 10 }}>{t(lang,"noAssetsFound")}</div>
            ) : (
              <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 16, overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                  <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
                    {[t(lang,"assetName"),t(lang,"site"),t(lang,"category"),t(lang,"status"),t(lang,"pmOverdue"),t(lang,"breakdowns"),t(lang,"totalDowntime"),t(lang,"riskLevel")].map(h => <th key={h} style={{ textAlign: "left", padding: "8px 10px", fontSize: 10, color: C.muted, fontWeight: 600, textTransform: "uppercase" }}>{h}</th>)}
                  </tr></thead>
                  <tbody>
                    {riskRowsFiltered.slice(0,150).map((r,i) => (
                      <tr key={r.asset.id} style={{ borderBottom: `1px solid ${C.border}22`, background: i%2===0?"transparent":C.surface+"44" }}>
                        <td style={{ padding: "8px 10px", color: C.text, fontWeight: 600 }}>{r.asset.name}</td>
                        <td style={{ padding: "8px 10px", color: C.subtle }}>{r.asset.location||"—"}</td>
                        <td style={{ padding: "8px 10px", color: C.subtle }}>{r.asset.category||"—"}</td>
                        <td style={{ padding: "8px 10px" }}><Badge label={r.asset.status||"—"} color={statusColor(r.asset.status)} /></td>
                        <td style={{ padding: "8px 10px", color: r.monthsOverdue>0||r.monthsOverdue===Infinity?C.red:C.subtle }}>{r.monthsOverdue===null?t(lang,"noPmPlan"):r.monthsOverdue===Infinity?t(lang,"neverServiced"):r.monthsOverdue>0?`${r.monthsOverdue} mo. ${t(lang,"overdue")}`:t(lang,"onSchedule")}</td>
                        <td style={{ padding: "8px 10px", color: C.subtle }}>{r.breakdownCount}</td>
                        <td style={{ padding: "8px 10px", color: C.subtle }}>{formatDowntime(r.downtimeHrs*60)}</td>
                        <td style={{ padding: "8px 10px" }}><Badge label={`${r.level} (${r.score})`} color={riskColorOf(r.level)} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
function PartsCatalogMgmt({ lang, isAdmin, isSupervisor, isEngineer, userRole }) {
  const [models, setModels] = useState([]);
  const [selectedModel, setSelectedModel] = useState(null);
  const [parts, setParts] = useState([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ part_name: "", part_number: "", supplier: "", unit_cost: "", notes: "" });
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));
  const [users, setUsers] = useState([]);
  const [categoryResp, setCategoryResp] = useState([]);
  const [editingModelResp, setEditingModelResp] = useState(false);
  const [modelRespName, setModelRespName] = useState("");
  const [editingCatResp, setEditingCatResp] = useState(null);
  const [catRespName, setCatRespName] = useState("");
  const [adjustments, setAdjustments] = useState([]);
  const [requestingAdj, setRequestingAdj] = useState(null);
  const [adjType, setAdjType] = useState("Add");
  const [adjQty, setAdjQty] = useState("");
  const [adjReason, setAdjReason] = useState("");
  const [modelCatFilter, setModelCatFilter] = useState("All");
  const [partSearch, setPartSearch] = useState("");
  const [partSearchResults, setPartSearchResults] = useState(null);
  const [searchingParts, setSearchingParts] = useState(false);
  const [catalogMode, setCatalogMode] = useState("model"); // "model" | "category"
  const [selectedSubcat, setSelectedSubcat] = useState(null); // { category, subcategory }
  const [knownSubcats, setKnownSubcats] = useState({});
  const [customSubcatInput, setCustomSubcatInput] = useState({});

  useEffect(() => {
    supabase.from("mhe_models").select("id, brand, model, category, subcategory, responsible_name, responsible_email").order("brand").order("model")
      .then(({ data }) => setModels(data || []));
    supabase.from("user_roles").select("name,email,role").in("role", ["maintenance","engineer","supervisor","admin"]).order("name")
      .then(({ data }) => setUsers(data || []));
    supabase.from("category_responsibility").select("*")
      .then(({ data }) => setCategoryResp(data || []));
    supabase.from("stock_adjustments").select("*").order("requested_at", { ascending: false })
      .then(({ data }) => setAdjustments(data || []));
    loadKnownSubcats();
  }, []);

  const loadKnownSubcats = async () => {
    const { data } = await supabase.from("subcategory_parts").select("category,subcategory");
    const map = {};
    WO_CATEGORIES.forEach(c => { map[c] = new Set(CATEGORY_SUBCATEGORIES[c] || []); });
    (data || []).forEach(r => { if (!map[r.category]) map[r.category] = new Set(); map[r.category].add(r.subcategory); });
    const out = {};
    Object.entries(map).forEach(([c, set]) => { out[c] = [...set].sort(); });
    setKnownSubcats(out);
  };

  const switchMode = (mode) => {
    setCatalogMode(mode);
    setSelectedModel(null);
    setSelectedSubcat(null);
    setParts([]);
    setShowForm(false);
  };

  const requestAdjustment = async (part) => {
    if (!adjQty || parseFloat(adjQty) <= 0) { setError(t(lang, "quantity")); return; }
    const scopeLabel = catalogMode==="model" ? selectedModel.model : `${selectedSubcat.category} / ${selectedSubcat.subcategory}`;
    const record = { id: uid("ADJ"), part_id: part.id, part_name: part.part_name, model: scopeLabel, part_source: catalogMode, adjustment_type: adjType, quantity: parseFloat(adjQty), reason: adjReason || null, requested_by: userRole?.name || "", requested_at: new Date().toISOString(), status: "Pending" };
    const { error: err } = await supabase.from("stock_adjustments").insert([record]);
    if (err) { setError(err.message); return; }
    setAdjustments(prev => [record, ...prev]);
    setRequestingAdj(null); setAdjQty(""); setAdjReason(""); setAdjType("Add");
    setSuccess(t(lang, "requestAdjustment"));
  };

  const approveAdjustment = async (adj) => {
    const table = adj.part_source === "subcategory" ? "subcategory_parts" : "model_parts";
    const { data: mp } = await supabase.from(table).select("stock_quantity").eq("id", adj.part_id).single();
    if (!mp) { setError("Part not found."); return; }
    const newQty = adj.adjustment_type === "Add" ? (mp.stock_quantity || 0) + adj.quantity : Math.max(0, (mp.stock_quantity || 0) - adj.quantity);
    await supabase.from(table).update({ stock_quantity: newQty }).eq("id", adj.part_id);
    await supabase.from("stock_adjustments").update({ status: "Approved", approved_by: userRole?.name || "", approved_at: new Date().toISOString() }).eq("id", adj.id);
    setAdjustments(prev => prev.map(a => a.id === adj.id ? { ...a, status: "Approved" } : a));
    setParts(prev => prev.map(p => p.id === adj.part_id ? { ...p, stock_quantity: newQty } : p));
    setSuccess(t(lang, "adjustmentApproved"));
  };

  const rejectAdjustment = async (adj) => {
    await supabase.from("stock_adjustments").update({ status: "Rejected", approved_by: userRole?.name || "", approved_at: new Date().toISOString() }).eq("id", adj.id);
    setAdjustments(prev => prev.map(a => a.id === adj.id ? { ...a, status: "Rejected" } : a));
    setSuccess(t(lang, "adjustmentRejected"));
  };

  const saveModelResponsible = async (name) => {
    if (!selectedModel) return;
    const u = users.find(x => x.name === name);
    const { error: err } = await supabase.from("mhe_models").update({ responsible_name: name||null, responsible_email: u?.email||null }).eq("id", selectedModel.id);
    if (err) { setError(err.message); return; }
    setModels(prev => prev.map(m => m.id===selectedModel.id ? { ...m, responsible_name: name||null, responsible_email: u?.email||null } : m));
    setSelectedModel(prev => ({ ...prev, responsible_name: name||null, responsible_email: u?.email||null }));
    setEditingModelResp(false);
  };

  const saveCategoryResponsible = async (category, name) => {
    const u = users.find(x => x.name === name);
    const existing = categoryResp.find(c => c.category === category);
    const record = { id: existing?.id || uid("CRSP"), category, responsible_name: name||null, responsible_email: u?.email||null };
    const { error: err } = await supabase.from("category_responsibility").upsert([record], { onConflict: "category" });
    if (err) { setError(err.message); return; }
    setCategoryResp(prev => existing ? prev.map(c => c.category===category?record:c) : [...prev, record]);
    setEditingCatResp(null);
  };

  useEffect(() => {
    if (catalogMode==="model") { if (selectedModel) loadModelParts(); else setParts([]); }
  }, [selectedModel, catalogMode]);

  useEffect(() => {
    if (catalogMode==="category") { if (selectedSubcat) loadSubcatParts(); else setParts([]); }
  }, [selectedSubcat, catalogMode]);

  const loadModelParts = async () => {
    setLoading(true);
    const { data } = await supabase.from("model_parts").select("*").eq("model_id", selectedModel.id).order("part_name");
    setParts(data || []);
    setLoading(false);
  };

  const loadSubcatParts = async () => {
    setLoading(true);
    const { data } = await supabase.from("subcategory_parts").select("*").eq("category", selectedSubcat.category).eq("subcategory", selectedSubcat.subcategory).order("part_name");
    setParts(data || []);
    setLoading(false);
  };

  const savePart = async () => {
    if (!form.part_name) return;
    if (catalogMode==="model" && !selectedModel) return;
    if (catalogMode==="category" && !selectedSubcat) return;
    setSaving(true);
    const table = catalogMode==="model" ? "model_parts" : "subcategory_parts";
    const record = catalogMode==="model"
      ? { id: uid("MPT"), model_id: selectedModel.id, model: selectedModel.model, brand: selectedModel.brand, part_name: form.part_name, part_number: form.part_number||null, supplier: form.supplier||null, unit_cost: parseFloat(form.unit_cost)||0, notes: form.notes||null }
      : { id: uid("SCP"), category: selectedSubcat.category, subcategory: selectedSubcat.subcategory, part_name: form.part_name, part_number: form.part_number||null, supplier: form.supplier||null, unit_cost: parseFloat(form.unit_cost)||0, notes: form.notes||null };
    const { error: err } = await supabase.from(table).insert([record]);
    if (err) { setError(err.message); } else {
      setParts(prev => [...prev, record]);
      setForm({ part_name: "", part_number: "", supplier: "", unit_cost: "", notes: "" });
      setShowForm(false); setSuccess("Part added!");
      if (catalogMode==="category") loadKnownSubcats();
    }
    setSaving(false);
  };

  const deletePart = async (id) => {
    const table = catalogMode==="model" ? "model_parts" : "subcategory_parts";
    await supabase.from(table).delete().eq("id", id);
    setParts(prev => prev.filter(p => p.id !== id));
  };

  const updatePartField = async (part, field, value) => {
    const table = catalogMode==="model" ? "model_parts" : "subcategory_parts";
    await supabase.from(table).update({ [field]: value }).eq("id", part.id);
    setParts(prev => prev.map(p => p.id===part.id ? { ...p, [field]: value } : p));
  };

  const addCustomSubcat = (category) => {
    const name = (customSubcatInput[category]||"").trim();
    if (!name) return;
    setCatalogMode("category");
    setSelectedModel(null);
    setSelectedSubcat({ category, subcategory: name });
    setCustomSubcatInput(p => ({ ...p, [category]: "" }));
  };

  const handleImport = (e) => {
    const file = e.target.files[0]; if (!file) return;
    setImporting(true); setError(null);
    const reader = new FileReader();
    reader.onload = async (evt) => {
      try {
        const wb = XLSX.read(evt.target.result, { type: "binary" });
        const data = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
        const records = [];
        if (catalogMode === "model") {
          for (const row of data) {
            const modelName = row["Model"] || row["model"] || "";
            const brand = row["Brand"] || row["brand"] || "";
            if (!modelName || !row["Part Name"]) continue;
            // Find model in DB
            const found = models.find(m => m.model.toLowerCase() === modelName.toLowerCase());
            if (!found) continue;
            records.push({ id: uid("MPT"), model_id: found.id, model: found.model, brand: found.brand || brand, part_name: row["Part Name"] || "", part_number: row["Part Number"] || null, supplier: row["Supplier"] || null, unit_cost: parseFloat(row["Unit Cost"]) || 0, notes: row["Notes"] || null });
          }
          if (records.length === 0) { setError("No valid rows found. Check column names."); setImporting(false); return; }
          const { error: err } = await supabase.from("model_parts").insert(records);
          if (err) { setError(err.message); } else { setSuccess(`${t(lang,"partImported")} (${records.length} parts)`); if (selectedModel) loadModelParts(); }
        } else {
          for (const row of data) {
            const category = row["Category"] || row["category"] || "";
            const subcategory = row["Subcategory"] || row["subcategory"] || "";
            if (!category || !subcategory || !row["Part Name"]) continue;
            records.push({ id: uid("SCP"), category, subcategory, part_name: row["Part Name"] || "", part_number: row["Part Number"] || null, supplier: row["Supplier"] || null, unit_cost: parseFloat(row["Unit Cost"]) || 0, notes: row["Notes"] || null });
          }
          if (records.length === 0) { setError("No valid rows found. Check column names."); setImporting(false); return; }
          const { error: err } = await supabase.from("subcategory_parts").insert(records);
          if (err) { setError(err.message); } else { setSuccess(`${t(lang,"partImported")} (${records.length} parts)`); loadKnownSubcats(); if (selectedSubcat) loadSubcatParts(); }
        }
      } catch { setError("Failed to parse file."); }
      setImporting(false);
    };
    reader.readAsBinaryString(file);
  };

  useEffect(() => {
    const q = partSearch.trim();
    if (!q) { setPartSearchResults(null); return; }
    setSearchingParts(true);
    const timer = setTimeout(async () => {
      const [mRes, sRes] = await Promise.all([
        supabase.from("model_parts").select("*").or(`part_name.ilike.%${q}%,part_number.ilike.%${q}%`).order("part_name").limit(30),
        supabase.from("subcategory_parts").select("*").or(`part_name.ilike.%${q}%,part_number.ilike.%${q}%`).order("part_name").limit(30),
      ]);
      const merged = [
        ...(mRes.data||[]).map(p => ({ ...p, _source: "model" })),
        ...(sRes.data||[]).map(p => ({ ...p, _source: "subcategory" })),
      ];
      setPartSearchResults(merged);
      setSearchingParts(false);
    }, 300);
    return () => clearTimeout(timer);
  }, [partSearch]);

  const jumpToPart = (part) => {
    if (part._source === "subcategory") {
      setCatalogMode("category");
      setSelectedModel(null);
      setSelectedSubcat({ category: part.category, subcategory: part.subcategory });
    } else {
      setCatalogMode("model");
      setSelectedSubcat(null);
      const model = models.find(m => m.id === part.model_id) || models.find(m => m.model === part.model);
      if (model) setSelectedModel(model);
    }
    setPartSearch(""); setPartSearchResults(null);
  };

  // Group models by brand, optionally scoped to a category
  const modelsInView = modelCatFilter==="All" ? models : models.filter(m => m.category===modelCatFilter);
  const brandGroups = modelsInView.reduce((acc, m) => {
    if (!acc[m.brand]) acc[m.brand] = [];
    acc[m.brand].push(m);
    return acc;
  }, {});

  return (
    <div>
      <ErrBanner msg={error} onDismiss={() => setError(null)} />
      <OkBanner msg={success} onDismiss={() => setSuccess(null)} />

      {/* Header */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20, flexWrap: "wrap", gap: 10 }}>
        <div style={{ fontSize: 18, fontWeight: 700, color: C.text }}>🔩 {t(lang,"partsCatalogMgmt")}</div>
        {isAdmin && (
          <div style={{ display: "flex", gap: 10 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 8, background: C.green+"22", color: C.green, border: `1px solid ${C.green}44`, borderRadius: 6, padding: "8px 16px", fontSize: 13, fontWeight: 700, cursor: importing?"not-allowed":"pointer", opacity: importing?0.7:1 }}>
              {importing ? t(lang,"importing") : `📥 ${t(lang,"importPartsExcel")}`}
              <input type="file" accept=".xlsx,.xls" onChange={handleImport} style={{ display: "none" }} disabled={importing} />
            </label>
          </div>
        )}
      </div>

      {/* Excel format hint */}
      <div style={{ background: C.blue+"11", border: `1px solid ${C.blue}33`, borderRadius: 8, padding: "10px 14px", fontSize: 12, color: C.blue, marginBottom: 20 }}>
        📋 {catalogMode==="model" ? t(lang,"excelFormat") : t(lang,"excelFormatCategory")}
      </div>

      {/* Category responsibility */}
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, padding: 16, marginBottom: 20 }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: C.text, marginBottom: 12 }}>👤 {t(lang,"categoryResponsibility")}</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 10 }}>
          {WO_CATEGORIES.map(cat => {
            const resp = categoryResp.find(c => c.category === cat);
            return (
              <div key={cat} style={{ background: C.surface, borderRadius: 8, padding: "10px 12px" }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: C.text, marginBottom: 4 }}>{CATEGORY_ICONS[cat]||"🔧"} {cat}</div>
                {isAdmin && editingCatResp===cat ? (
                  <div style={{ display: "flex", gap: 6 }}>
                    <select value={catRespName} onChange={e => setCatRespName(e.target.value)} style={{ flex: 1, background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "5px 8px", color: C.text, fontSize: 12 }}>
                      <option value="">{t(lang,"unassigned")}</option>
                      {users.map(u => <option key={u.name} value={u.name}>{u.name}</option>)}
                    </select>
                    <Btn small onClick={() => saveCategoryResponsible(cat, catRespName)}>{t(lang,"save")}</Btn>
                  </div>
                ) : (
                  <div onClick={() => { if (isAdmin) { setEditingCatResp(cat); setCatRespName(resp?.responsible_name||""); } }} style={{ fontSize: 12, color: resp?.responsible_name?C.accent:C.muted, cursor: isAdmin?"pointer":"default" }}>
                    {resp?.responsible_name || t(lang,"unassigned")} {isAdmin && "✏️"}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Pending stock adjustments (engineer/admin approval queue) */}
      {isEngineer && adjustments.some(a => a.status==="Pending") && (
        <div style={{ background: C.card, border: `1px solid ${C.yellow}44`, borderRadius: 12, padding: 16, marginBottom: 20 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: C.text, marginBottom: 12 }}>⏳ {t(lang,"pendingAdjustments")}</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {adjustments.filter(a => a.status==="Pending").map(adj => (
              <div key={adj.id} style={{ background: C.surface, borderRadius: 8, padding: "10px 14px", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                <div style={{ fontSize: 12, color: C.subtle }}>
                  <span style={{ color: C.text, fontWeight: 700 }}>{adj.part_name}</span> ({adj.model}) — {adj.adjustment_type==="Add"?`+${adj.quantity}`:`-${adj.quantity}`} · {t(lang,"requestedBy")}: {adj.requested_by}
                  {adj.reason && <div style={{ color: C.muted, marginTop: 2 }}>{adj.reason}</div>}
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  <Btn small onClick={() => approveAdjustment(adj)}>✓ {t(lang,"approveAdjustment")}</Btn>
                  <Btn small variant="danger" onClick={() => rejectAdjustment(adj)}>✕ {t(lang,"rejectAdjustment")}</Btn>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Global part search */}
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, padding: 16, marginBottom: 20 }}>
        <div style={{ display: "flex", gap: 8 }}>
          <input value={partSearch} onChange={e => setPartSearch(e.target.value)} placeholder={t(lang,"searchPartsPlaceholder")}
            style={{ flex: 1, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "9px 12px", color: C.text, fontSize: 13 }} />
        </div>
        {partSearch.trim() && (
          searchingParts ? <Spinner lang={lang} /> : (
            <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 6, maxHeight: 260, overflowY: "auto" }}>
              {(partSearchResults||[]).length===0 ? (
                <div style={{ fontSize: 12, color: C.muted }}>{t(lang,"noPartsFound")}</div>
              ) : partSearchResults.map(p => (
                <div key={p.id} onClick={() => jumpToPart(p)} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", background: C.surface, borderRadius: 8, padding: "8px 12px", cursor: "pointer" }}>
                  <div>
                    <span style={{ color: C.text, fontWeight: 600, fontSize: 13 }}>{p.part_name}</span>
                    <span style={{ color: C.muted, fontSize: 12 }}> {p.part_number?`(${p.part_number})`:""} — {p._source==="subcategory" ? `${p.category} / ${p.subcategory}` : `${p.brand} ${p.model}`}</span>
                  </div>
                  <Badge label={(p.stock_quantity||0)===0?t(lang,"outOfStock"):`${p.stock_quantity||0}`} color={(p.stock_quantity||0)===0?C.red:C.muted} />
                </div>
              ))}
            </div>
          )
        )}
      </div>

      {/* Catalog mode toggle */}
      <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
        <button onClick={() => switchMode("model")} style={{ background: catalogMode==="model"?C.accent:C.card, color: catalogMode==="model"?"#fff":C.muted, border: `1px solid ${catalogMode==="model"?C.accent:C.border}`, borderRadius: 6, padding: "8px 16px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>🏭 {t(lang,"byEquipmentModel")}</button>
        <button onClick={() => switchMode("category")} style={{ background: catalogMode==="category"?C.accent:C.card, color: catalogMode==="category"?"#fff":C.muted, border: `1px solid ${catalogMode==="category"?C.accent:C.border}`, borderRadius: 6, padding: "8px 16px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>🗂 {t(lang,"byCategory")}</button>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "280px 1fr", gap: 20, alignItems: "start" }}>
        {catalogMode==="model" ? (
        /* Model List */
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, overflow: "hidden" }}>
          <div style={{ padding: "14px 16px", borderBottom: `1px solid ${C.border}` }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: C.text, marginBottom: 8 }}>📦 {t(lang,"selectModel")}</div>
            <select value={modelCatFilter} onChange={e => setModelCatFilter(e.target.value)} style={{ width: "100%", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "6px 8px", color: C.text, fontSize: 12 }}>
              <option value="All">{t(lang,"all")} {t(lang,"category")}</option>
              {WO_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          <div style={{ maxHeight: 600, overflowY: "auto" }}>
            {Object.keys(brandGroups).length===0 && <div style={{ padding: 16, fontSize: 12, color: C.muted, textAlign: "center" }}>{t(lang,"noModelsInCategory")}</div>}
            {Object.entries(brandGroups).map(([brand, brandModels]) => (
              <div key={brand}>
                <div style={{ padding: "8px 16px", fontSize: 11, color: C.muted, fontWeight: 700, textTransform: "uppercase", background: C.surface, letterSpacing: "0.07em" }}>{brand}</div>
                {brandModels.map(m => {
                  const isSelected = selectedModel?.id === m.id;
                  return (
                    <div key={m.id} onClick={() => setSelectedModel(m)} style={{ padding: "10px 16px", cursor: "pointer", background: isSelected?C.accent+"22":"transparent", borderLeft: `3px solid ${isSelected?C.accent:"transparent"}`, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <div>
                        <div style={{ fontSize: 13, fontWeight: isSelected?700:400, color: isSelected?C.accent:C.text }}>{m.model}</div>
                        <div style={{ fontSize: 11, color: C.muted }}>{m.subcategory || m.category}</div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
        ) : (
        /* Category / Subcategory List */
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, overflow: "hidden" }}>
          <div style={{ padding: "14px 16px", borderBottom: `1px solid ${C.border}`, fontSize: 13, fontWeight: 700, color: C.text }}>🗂 {t(lang,"selectCategory")}</div>
          <div style={{ maxHeight: 600, overflowY: "auto" }}>
            {WO_CATEGORIES.map(cat => (
              <div key={cat}>
                <div style={{ padding: "8px 16px", fontSize: 11, color: C.muted, fontWeight: 700, textTransform: "uppercase", background: C.surface, letterSpacing: "0.07em" }}>{CATEGORY_ICONS[cat]||"🔧"} {cat}</div>
                {(knownSubcats[cat]||[]).map(sc => {
                  const isSelected = selectedSubcat?.category===cat && selectedSubcat?.subcategory===sc;
                  return (
                    <div key={sc} onClick={() => setSelectedSubcat({ category: cat, subcategory: sc })} style={{ padding: "10px 16px", cursor: "pointer", background: isSelected?C.accent+"22":"transparent", borderLeft: `3px solid ${isSelected?C.accent:"transparent"}` }}>
                      <div style={{ fontSize: 13, fontWeight: isSelected?700:400, color: isSelected?C.accent:C.text }}>{sc}</div>
                    </div>
                  );
                })}
                {isAdmin && (
                  <div style={{ padding: "6px 16px 10px", display: "flex", gap: 4 }}>
                    <input value={customSubcatInput[cat]||""} onChange={e => setCustomSubcatInput(p => ({ ...p, [cat]: e.target.value }))} onKeyDown={e => e.key==="Enter" && addCustomSubcat(cat)} placeholder={t(lang,"addSubcategory")}
                      style={{ flex: 1, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 4, padding: "4px 6px", color: C.text, fontSize: 11 }} />
                    <button onClick={() => addCustomSubcat(cat)} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 4, color: C.accent, cursor: "pointer", fontSize: 11, padding: "0 8px" }}>+</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
        )}

        {/* Parts Panel */}
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, padding: 20 }}>
          {(catalogMode==="model" ? !selectedModel : !selectedSubcat) ? (
            <div style={{ textAlign: "center", padding: 60, color: C.muted, fontSize: 13 }}>
              <div style={{ fontSize: 40, marginBottom: 12 }}>🔩</div>
              {catalogMode==="model" ? t(lang,"noModelSelected") : t(lang,"noSubcategorySelected")}
            </div>
          ) : (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
                {catalogMode==="model" ? (
                  <div>
                    <div style={{ fontSize: 16, fontWeight: 700, color: C.text }}>{selectedModel.brand} {selectedModel.model}</div>
                    <div style={{ fontSize: 12, color: C.muted }}>{selectedModel.subcategory} · {parts.length} {t(lang,"partsCount")}</div>
                    {isAdmin && editingModelResp ? (
                      <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                        <select value={modelRespName} onChange={e => setModelRespName(e.target.value)} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "5px 8px", color: C.text, fontSize: 12 }}>
                          <option value="">{t(lang,"unassigned")}</option>
                          {users.map(u => <option key={u.name} value={u.name}>{u.name}</option>)}
                        </select>
                        <Btn small onClick={() => saveModelResponsible(modelRespName)}>{t(lang,"save")}</Btn>
                      </div>
                    ) : (
                      <div onClick={() => { if (isAdmin) { setEditingModelResp(true); setModelRespName(selectedModel.responsible_name||""); } }} style={{ fontSize: 12, color: selectedModel.responsible_name?C.accent:C.muted, cursor: isAdmin?"pointer":"default", marginTop: 4 }}>
                        👤 {t(lang,"responsibleUser")}: {selectedModel.responsible_name || t(lang,"unassigned")} {isAdmin && "✏️"}
                      </div>
                    )}
                  </div>
                ) : (
                  <div>
                    <div style={{ fontSize: 16, fontWeight: 700, color: C.text }}>{CATEGORY_ICONS[selectedSubcat.category]||"🔧"} {selectedSubcat.subcategory}</div>
                    <div style={{ fontSize: 12, color: C.muted }}>{selectedSubcat.category} · {parts.length} {t(lang,"partsCount")}</div>
                  </div>
                )}
                {isAdmin && <Btn onClick={() => setShowForm(v => !v)}>{t(lang,"addPartToModel")}</Btn>}
              </div>

              {isAdmin && showForm && (
                <div style={{ background: C.surface, border: `1px solid ${C.accent}44`, borderRadius: 10, padding: 16, marginBottom: 16 }}>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 10 }}>
                    <Input label={t(lang,"partName")} value={form.part_name} onChange={f("part_name")} />
                    <Input label={t(lang,"partNumber")} value={form.part_number} onChange={f("part_number")} />
                    <Input label={t(lang,"supplier")} value={form.supplier} onChange={f("supplier")} />
                    <Input label={t(lang,"unitCostLabel")} value={form.unit_cost} onChange={f("unit_cost")} type="number" />
                    <Input label={t(lang,"descriptionNotes")} value={form.notes} onChange={f("notes")} />
                  </div>
                  <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                    <Btn onClick={savePart} disabled={saving}>{saving?t(lang,"saving"):t(lang,"save")}</Btn>
                    <Btn variant="secondary" onClick={() => setShowForm(false)}>{t(lang,"cancel")}</Btn>
                  </div>
                </div>
              )}

              {loading ? <Spinner lang={lang} /> : parts.length === 0 ? (
                <div style={{ textAlign: "center", padding: 40, color: C.muted, fontSize: 13 }}>{t(lang,"noPartsInCatalog")}</div>
              ) : (
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                    <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
                      {[t(lang,"partName"),t(lang,"partNumber"),t(lang,"unitCostLabel"),t(lang,"currentStock"),t(lang,"minStockLevel"),t(lang,"supplier"),t(lang,"descriptionNotes"),""].map(h => <th key={h} style={{ textAlign: "left", padding: "8px 12px", fontSize: 11, color: C.muted, fontWeight: 600, textTransform: "uppercase" }}>{h}</th>)}
                    </tr></thead>
                    <tbody>
                      {parts.map((part, i) => (
                        <tr key={part.id} style={{ borderBottom: `1px solid ${C.border}22`, background: i%2===0?"transparent":C.surface+"44" }}>
                          <td style={{ padding: "10px 12px", color: C.text, fontWeight: 600 }}>{part.part_name}</td>
                          <td style={{ padding: "10px 12px", color: C.subtle, fontFamily: "monospace", fontSize: 11 }}>{part.part_number||"—"}</td>
                          <td style={{ padding: "10px 12px", color: C.accent, fontWeight: 700 }}>{part.unit_cost?`$${part.unit_cost}`:"—"}</td>
                          <td style={{ padding: "10px 12px" }}>
                            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                {isAdmin ? (
                                  <input type="number" value={part.stock_quantity||0} onChange={e => updatePartField(part, "stock_quantity", parseFloat(e.target.value)||0)}
                                    style={{ width: 60, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 4, padding: "3px 6px", color: C.text, fontSize: 12 }} />
                                ) : (
                                  <span style={{ color: C.text, fontWeight: 700 }}>{part.stock_quantity||0}</span>
                                )}
                                {(part.stock_quantity||0)===0 && <span style={{ fontSize: 10, color: C.red, fontWeight: 700 }}>{t(lang,"outOfStock")}</span>}
                                {(part.stock_quantity||0)>0 && (part.stock_quantity||0)<=(part.min_stock_level||1) && <span style={{ fontSize: 10, color: C.yellow, fontWeight: 700 }}>{t(lang,"lowStock")}</span>}
                              </div>
                              {isSupervisor && !isAdmin && (
                                requestingAdj===part.id ? (
                                  <div style={{ display: "flex", flexDirection: "column", gap: 4, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: 6, minWidth: 160 }}>
                                    <select value={adjType} onChange={e => setAdjType(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 4, padding: "3px 6px", color: C.text, fontSize: 11 }}>
                                      <option value="Add">{t(lang,"addToStock")}</option>
                                      <option value="Deduct">{t(lang,"deductFromStock")}</option>
                                    </select>
                                    <input type="number" placeholder={t(lang,"quantity")} value={adjQty} onChange={e => setAdjQty(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 4, padding: "3px 6px", color: C.text, fontSize: 11 }} />
                                    <input type="text" placeholder={t(lang,"reason")} value={adjReason} onChange={e => setAdjReason(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 4, padding: "3px 6px", color: C.text, fontSize: 11 }} />
                                    <div style={{ display: "flex", gap: 4 }}>
                                      <Btn small onClick={() => requestAdjustment(part)}>{t(lang,"save")}</Btn>
                                      <Btn small variant="secondary" onClick={() => { setRequestingAdj(null); setAdjQty(""); setAdjReason(""); }}>{t(lang,"cancel")}</Btn>
                                    </div>
                                  </div>
                                ) : (
                                  <button onClick={() => { setRequestingAdj(part.id); setAdjType("Add"); setAdjQty(""); setAdjReason(""); }} style={{ background: "none", border: "none", color: C.accent, cursor: "pointer", fontSize: 11, padding: 0, textAlign: "left" }}>✎ {t(lang,"requestAdjustment")}</button>
                                )
                              )}
                            </div>
                          </td>
                          <td style={{ padding: "10px 12px" }}>
                            {isAdmin ? (
                              <input type="number" value={part.min_stock_level||1} onChange={e => updatePartField(part, "min_stock_level", parseFloat(e.target.value)||1)}
                                style={{ width: 50, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 4, padding: "3px 6px", color: C.text, fontSize: 12 }} />
                            ) : <span style={{ color: C.subtle }}>{part.min_stock_level||1}</span>}
                          </td>
                          <td style={{ padding: "10px 12px", color: C.subtle }}>{part.supplier||"—"}</td>
                          <td style={{ padding: "10px 12px", color: C.muted, fontSize: 12 }}>{part.notes||"—"}</td>
                          <td style={{ padding: "10px 12px" }}>{isAdmin && <Btn small variant="danger" onClick={() => deletePart(part.id)}>{t(lang,"del")}</Btn>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
function MySubmissions({ userRole, lang }) {
  const [logs, setLogs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [expandedLog, setExpandedLog] = useState(null);

  useEffect(() => { loadMine(); }, []);

  const loadMine = async () => {
    setLoading(true);
    const { data } = await supabase.from("maintenance_logs").select("*").eq("performed_by", userRole.name).order("start_date", { ascending: false }).limit(50);
    setLogs(data || []);
    setLoading(false);
  };

  const pending = logs.filter(l => l.approval_status === "Pending");
  const approved = logs.filter(l => l.approval_status === "Approved");
  const rejected = logs.filter(l => l.approval_status === "Rejected");

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20 }}>
        <div style={{ fontSize: 18, fontWeight: 700, color: C.text }}>📝 {t(lang,"mySubmissions")}</div>
        <button onClick={loadMine} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "6px 12px", color: C.muted, cursor: "pointer", fontSize: 12 }}>↻ {t(lang,"refresh")}</button>
      </div>

      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 24 }}>
        <StatCard icon="⏳" label={t(lang,"pendingApproval")} value={pending.length} color={C.yellow} />
        <StatCard icon="✅" label={t(lang,"approved")} value={approved.length} color={C.green} />
        <StatCard icon="❌" label={t(lang,"rejected")} value={rejected.length} color={C.red} />
      </div>

      {loading ? <Spinner lang={lang} /> : logs.length === 0 ? (
        <div style={{ textAlign: "center", padding: 40, color: C.muted, fontSize: 13 }}>{t(lang,"noSubmissions")}</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {logs.map(log => {
            const color = log.approval_status === "Approved" ? C.green : log.approval_status === "Rejected" ? C.red : C.yellow;
            return (
              <div key={log.id} style={{ background: C.card, border: `1px solid ${color}44`, borderRadius: 10, overflow: "hidden" }}>
                <div onClick={() => setExpandedLog(expandedLog===log.id?null:log.id)} style={{ padding: 14, cursor: "pointer", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                  <div>
                    <div style={{ fontSize: 14, fontWeight: 700, color: C.text }}>{log.title}</div>
                    <div style={{ fontSize: 11, color: C.muted }}>{log.asset_name} · {fmtDate(log.start_date)}</div>
                  </div>
                  <Badge label={log.approval_status||"—"} color={color} />
                </div>
                {expandedLog===log.id && (
                  <div style={{ padding: "0 14px 14px", borderTop: `1px solid ${C.border}` }}>
                    {log.description && <div style={{ marginTop: 10, fontSize: 13, color: C.subtle, lineHeight: 1.6, background: C.surface, borderRadius: 8, padding: 12 }}>{log.description}</div>}
                    {log.approval_status === "Approved" && log.approved_by && (
                      <div style={{ marginTop: 10, background: C.green+"11", border: `1px solid ${C.green}33`, borderRadius: 8, padding: "10px 14px", fontSize: 12, color: C.green }}>
                        ✅ Approved by <strong>{log.approved_by}</strong> · {log.approved_at ? fmtDateTime(log.approved_at) : ""}
                        {log.approved_signature && <div style={{ marginTop: 4, fontStyle: "italic" }}>Signed: "{log.approved_signature}"</div>}
                      </div>
                    )}
                    {log.approval_status === "Rejected" && log.rejection_notes && (
                      <div style={{ marginTop: 10, background: C.red+"11", border: `1px solid ${C.red}33`, borderRadius: 8, padding: "10px 14px", fontSize: 12, color: C.red }}>
                        ❌ {log.rejection_notes}
                      </div>
                    )}
                    {log.approval_status === "Pending" && (
                      <div style={{ marginTop: 10, background: C.yellow+"11", border: `1px solid ${C.yellow}33`, borderRadius: 8, padding: "10px 14px", fontSize: 12, color: C.yellow }}>
                        ⏳ Waiting for supervisor approval
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
function PendingApprovals({ userRole, isAdmin, lang, assets, vendors, onJumpToBreakdowns }) {
  const [logs, setLogs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [expandedLog, setExpandedLog] = useState(null);
  const [parts, setParts] = useState({});

  useEffect(() => { loadPending(); }, []);

  const loadPending = async () => {
    setLoading(true);
    const { data } = await supabase.from("maintenance_logs").select("*").eq("approval_status", "Pending").order("start_date", { ascending: false });
    setLogs(data || []);
    setLoading(false);
  };

  const loadParts = async (logId) => {
    const { data } = await supabase.from("spare_parts").select("*").eq("log_id", logId);
    setParts(prev => ({ ...prev, [logId]: data || [] }));
  };

  const toggleLog = (logId) => {
    setExpandedLog(expandedLog===logId?null:logId);
    if (!parts[logId]) loadParts(logId);
  };

  // Determine scope
  const supervisedSites = userRole.supervised_sites;
  const supervisedCategories = userRole.supervised_categories;

  const isInScope = (log) => {
    if (isAdmin) return true;
    const asset = (assets||[]).find(a => a.id === log.asset_id) || (assets||[]).find(a => a.name === log.asset_name);
    const site = asset?.location;
    const category = asset?.category;
    const siteMatch = !supervisedSites?.length || (site && supervisedSites.includes(site));
    const categoryMatch = !supervisedCategories?.length || (category && supervisedCategories.includes(category));
    return siteMatch && categoryMatch;
  };

  const inScopeLogs = logs.filter(isInScope);
  const outOfScopeLogs = logs.filter(l => !isInScope(l));

  const LogCard = ({ log, dimmed }) => (
    <div style={{ background: C.card, border: `1px solid ${dimmed?C.border:C.yellow+"44"}`, borderRadius: 10, overflow: "hidden", opacity: dimmed?0.6:1 }}>
      <div onClick={() => toggleLog(log.id)} style={{ padding: "14px 18px", cursor: "pointer", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ fontSize: 18 }}>{log.log_type==="Preventive Maintenance"?"🔧":log.log_type==="Corrective Repair"?"🔨":"🔍"}</span>
          <div>
            <div style={{ fontSize: 14, fontWeight: 700, color: C.text }}>{log.title}</div>
            <div style={{ fontSize: 11, color: C.muted }}>{log.asset_name} · {fmtDate(log.start_date)} · {log.performed_by}</div>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          {dimmed && <Badge label={t(lang,"outOfScope")} color={C.muted} />}
          <Badge label={t(lang,"pendingApproval")} color={C.yellow} />
          {log.cost>0 && <span style={{ fontSize: 12, color: C.accent, fontWeight: 700 }}>${log.cost}</span>}
          <span style={{ color: C.muted }}>{expandedLog===log.id?"▲":"▼"}</span>
        </div>
      </div>
      {expandedLog===log.id && (
        <div style={{ padding: "0 18px 18px", borderTop: `1px solid ${C.border}` }}>
          {log.description && <div style={{ marginTop: 12, padding: 12, background: C.surface, borderRadius: 8, fontSize: 13, color: C.subtle, lineHeight: 1.6 }}>{log.description}</div>}
          {parts[log.id]?.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <div style={{ fontSize: 12, fontWeight: 700, color: C.text, marginBottom: 8 }}>{t(lang,"spareParts")}</div>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                <tbody>
                  {parts[log.id].map(p => (
                    <tr key={p.id} style={{ borderBottom: `1px solid ${C.border}22` }}>
                      <td style={{ padding: "6px 8px", color: C.text }}>{p.part_name}</td>
                      <td style={{ padding: "6px 8px", color: C.subtle }}>x{p.quantity}</td>
                      <td style={{ padding: "6px 8px", color: C.accent, fontWeight: 700 }}>${p.total_cost||0}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {log.breakdown_id || log.issue_id ? (
            <div style={{ marginTop: 12, background: C.blue+"11", border: `1px solid ${C.blue}33`, borderRadius: 8, padding: 12, fontSize: 12, color: C.blue }}>
              <div style={{ marginBottom: 8 }}>ℹ️ This log is linked to a {log.breakdown_id ? "breakdown" : "issue"}. Approve it from the <strong>Breakdowns & Issues</strong> tab so the operator confirmation step isn't skipped.</div>
              <Btn small onClick={onJumpToBreakdowns} color={C.blue}>{t(lang,"goToBreakdownsTab")}</Btn>
            </div>
          ) : (isAdmin || !dimmed) && (
            <ApprovalSection log={log} lang={lang} userRole={userRole} onApproved={() => setLogs(prev => prev.filter(l => l.id!==log.id))} onRejected={() => setLogs(prev => prev.filter(l => l.id!==log.id))} />
          )}
        </div>
      )}
    </div>
  );

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20 }}>
        <div style={{ fontSize: 18, fontWeight: 700, color: C.text }}>⏳ {t(lang,"pendingApprovalsSection")}</div>
        <button onClick={loadPending} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "6px 12px", color: C.muted, cursor: "pointer", fontSize: 12 }}>↻ {t(lang,"refresh")}</button>
      </div>

      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 24 }}>
        <StatCard icon="⏳" label={t(lang,"pendingApprovalsSection")} value={logs.length} color={C.yellow} />
        <StatCard icon="📍" label={t(lang,"supervisedSites")} value={supervisedSites?.length || t(lang,"allSitesScope")} color={C.blue} />
        <StatCard icon="🔧" label={t(lang,"supervisedCategories")} value={supervisedCategories?.length || t(lang,"allCategoriesScope")} color={C.purple} />
      </div>

      {loading ? <Spinner lang={lang} /> : logs.length === 0 ? (
        <div style={{ textAlign: "center", padding: 40, color: C.muted, fontSize: 13 }}>{t(lang,"noPendingApprovals")}</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {inScopeLogs.map(log => <LogCard key={log.id} log={log} dimmed={false} />)}
          {outOfScopeLogs.length > 0 && (
            <>
              <div style={{ fontSize: 12, color: C.muted, marginTop: 10, marginBottom: 4, textTransform: "uppercase" }}>{t(lang,"outOfScope")}</div>
              {outOfScopeLogs.map(log => <LogCard key={log.id} log={log} dimmed={true} />)}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Roles & authorities ───────────────────────────────────────────────────
// Documents what each role (plus the two per-user override flags) can
// actually do, derived from the real isAdmin/isSupervisor/isMaintenance/
// isEngineer gates used throughout this file. Read-only reference — it
// doesn't change enforcement, it just shows it accurately in one place.
const ALL_ROLES = ["requester","operations","maintenance","supervisor","engineer","admin"];
const AUTHORITY_ITEMS = [
  { section: "Core", key: "view_overview", label: "View Overview dashboard", roles: ALL_ROLES },
  { section: "Core", key: "view_breakdowns", label: "View Breakdowns & Issues", roles: ALL_ROLES },
  { section: "Core", key: "report_breakdowns", label: "Report a breakdown or issue", roles: ALL_ROLES, perUserFlag: "can_report_breakdowns" },
  { section: "Core", key: "view_tickets", label: "View Tickets", roles: ALL_ROLES },
  { section: "Core", key: "open_tickets", label: "Open a new ticket", roles: ALL_ROLES, perUserFlag: "can_open_tickets" },
  { section: "Work Orders & Assets", key: "my_submissions", label: "Track \"My Submissions\"", roles: ["maintenance","engineer"] },
  { section: "Work Orders & Assets", key: "view_work_orders", label: "View Work Orders", roles: ["maintenance","supervisor","engineer","admin"] },
  { section: "Work Orders & Assets", key: "assign_work", label: "Assign work orders/breakdowns to technicians", roles: ["supervisor","engineer","admin"] },
  { section: "Work Orders & Assets", key: "view_assets", label: "View Assets tab", roles: ["supervisor","engineer","admin"] },
  { section: "Work Orders & Assets", key: "change_asset_status", label: "Change asset status / print QR codes", roles: ["supervisor","engineer","admin"] },
  { section: "Work Orders & Assets", key: "edit_assets", label: "Add, edit, or delete assets", roles: ["admin"] },
  { section: "Work Orders & Assets", key: "view_vendors", label: "View Vendors", roles: ["supervisor","engineer","admin"] },
  { section: "Work Orders & Assets", key: "manage_vendors", label: "Add, edit, or delete vendors", roles: ["admin"] },
  { section: "Work Orders & Assets", key: "pm_planner", label: "PM Planner / generate PM work orders", roles: ["supervisor","engineer","admin"] },
  { section: "Work Orders & Assets", key: "calendar", label: "View Calendar", roles: ["maintenance","supervisor","engineer","admin"] },
  { section: "Work Orders & Assets", key: "reports", label: "View Reports (KPIs, Risk Assessment, Compliance)", roles: ["supervisor","engineer","admin"] },
  { section: "Approvals", key: "pending_approvals", label: "Approve maintenance logs (Maintenance submissions)", roles: ["supervisor","engineer","admin"] },
  { section: "Approvals", key: "approve_supervisor_logs", label: "Approve logs submitted by a Supervisor (escalated)", roles: ["engineer","admin"] },
  { section: "Approvals", key: "approve_breakdowns", label: "Approve breakdown/issue resolutions", roles: ["supervisor","engineer","admin"] },
  { section: "Approvals", key: "request_stock_adjustments", label: "Request stock/spare-parts adjustments", roles: ["supervisor","engineer","admin"] },
  { section: "Approvals", key: "approve_stock_adjustments", label: "Approve stock/spare-parts adjustments", roles: ["engineer","admin"] },
  { section: "Procurement & Parts", key: "insurance", label: "Manage Insurance policies", roles: ["engineer","admin"] },
  { section: "Procurement & Parts", key: "purchase_orders", label: "Create/manage Purchase Orders", roles: ["engineer","admin"] },
  { section: "Procurement & Parts", key: "parts_catalog", label: "Manage Parts Catalog", roles: ["supervisor","engineer","admin"] },
  { section: "Tickets", key: "assign_tickets", label: "Assign tickets, set target dates, convert to Work Order", roles: ["supervisor","engineer","admin"] },
  { section: "Tickets", key: "split_tickets", label: "Split a ticket into sub-tickets", roles: ["engineer","admin"] },
  { section: "Tickets", key: "close_main_ticket", label: "Close a main ticket with sub-tickets", roles: ["admin"], note: "also allowed for the original requester, any role" },
  { section: "Admin", key: "site_documents", label: "Manage Sites & Site Documents (licenses, layouts)", roles: ["admin"] },
  { section: "Admin", key: "user_management", label: "Manage Users (create/edit/delete, unlock accounts)", roles: ["admin"] },
  { section: "Admin", key: "audit_trail", label: "View Audit Trail", roles: ["admin"] },
];
const roleHasAuthority = (role, item) => item.roles.includes(role);
const userAuthorities = (user) => AUTHORITY_ITEMS.map(item => {
  let granted = roleHasAuthority(user.role, item);
  if (granted && item.perUserFlag) granted = user[item.perUserFlag] !== false;
  return { ...item, granted };
});

function AuthorityMatrixModal({ onClose, lang }) {
  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 1000, padding: 16, overflowY: "auto" }}>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, width: "100%", maxWidth: 1000, marginTop: 20, marginBottom: 20 }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
          <div>
            <div style={{ fontSize: 17, fontWeight: 700, color: C.text }}>📊 {t(lang,"authorityMatrix")}</div>
            <div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{t(lang,"authorityMatrixHint")}</div>
          </div>
          <button onClick={onClose} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 18, padding: "2px 10px" }}>✕</button>
        </div>
        <div style={{ padding: 24, overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
            <thead>
              <tr style={{ borderBottom: `1px solid ${C.border}` }}>
                <th style={{ textAlign: "left", padding: "8px 10px", fontSize: 10, color: C.muted, fontWeight: 600, textTransform: "uppercase" }}>{t(lang,"authority")}</th>
                {ALL_ROLES.map(r => <th key={r} style={{ textAlign: "center", padding: "8px 10px", fontSize: 10, color: C.muted, fontWeight: 600, textTransform: "uppercase" }}>{r}</th>)}
              </tr>
            </thead>
            <tbody>
              {AUTHORITY_ITEMS.map((item, i) => (
                <tr key={item.key} style={{ borderBottom: `1px solid ${C.border}22`, background: i%2===0?"transparent":C.surface+"44" }}>
                  <td style={{ padding: "8px 10px", color: C.text }}>
                    {item.label}
                    {item.perUserFlag && <span style={{ color: C.muted, fontSize: 10 }}> {t(lang,"perUserOverride")}</span>}
                    {item.note && <div style={{ fontSize: 10, color: C.muted, marginTop: 2 }}>{item.note}</div>}
                  </td>
                  {ALL_ROLES.map(r => (
                    <td key={r} style={{ padding: "8px 10px", textAlign: "center" }}>
                      {roleHasAuthority(r, item) ? <span style={{ color: C.green }}>✅</span> : <span style={{ color: C.muted }}>—</span>}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function UserAuthoritiesModal({ user, onClose, lang }) {
  const authorities = userAuthorities(user);
  const bySection = {};
  authorities.forEach(a => { (bySection[a.section] = bySection[a.section]||[]).push(a); });
  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 1000, padding: 16, overflowY: "auto" }}>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, width: "100%", maxWidth: 560, marginTop: 20, marginBottom: 20 }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
          <div>
            <div style={{ fontSize: 17, fontWeight: 700, color: C.text }}>📋 {t(lang,"authorities")} — {user.name}</div>
            <div style={{ fontSize: 12, color: C.muted, marginTop: 4, textTransform: "uppercase" }}>{user.role}</div>
          </div>
          <button onClick={onClose} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 18, padding: "2px 10px" }}>✕</button>
        </div>
        <div style={{ padding: 24 }}>
          {Object.entries(bySection).map(([section, items]) => (
            <div key={section} style={{ marginBottom: 18 }}>
              <div style={{ fontSize: 11, color: C.muted, fontWeight: 700, textTransform: "uppercase", marginBottom: 8 }}>{section}</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {items.map(a => (
                  <div key={a.key} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: a.granted?C.text:C.muted }}>
                    <span>{a.granted?"✅":"🚫"}</span>
                    <span>{a.label}</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function UserManagement({ lang, sites, userRole }) {
  const [users, setUsers] = useState([]); const [loading, setLoading] = useState(true); const [showForm, setShowForm] = useState(false); const [saving, setSaving] = useState(false); const [error, setError] = useState(null); const [success, setSuccess] = useState(null);
  const [identifierType, setIdentifierType] = useState("email"); // "email" | "phone"
  const [authUser, setAuthUser] = useState(null);
  const [showMatrix, setShowMatrix] = useState(false);
  const [form, setForm] = useState({ email: "", phone: "", password: "", name: "", role: "operations", site: "", department: "", supervised_sites: [], supervised_categories: [], can_report_breakdowns: true, can_open_tickets: true });
  const f = (k) => (v) => setForm(p => ({ ...p, [k]: v }));
  const resetForm = () => { setForm({ email: "", phone: "", password: "", name: "", role: "operations", site: "", department: "", supervised_sites: [], supervised_categories: [], can_report_breakdowns: true, can_open_tickets: true }); setIdentifierType("email"); };

  useEffect(() => { loadUsers(); }, []);
  const loadUsers = async () => { setLoading(true); const { data } = await supabase.from("user_roles").select("*").order("name"); setUsers(data||[]); setLoading(false); };

  const submit = async () => {
    if (!form.name) { setError(t(lang,"fullName")); return; }
    if (identifierType === "email" && !form.email) { setError(t(lang,"email")); return; }
    if (identifierType === "phone" && !form.phone) { setError(t(lang,"phone")); return; }
    setSaving(true); setError(null);
    const scopedSites = form.role==="supervisor" ? (form.supervised_sites.length?form.supervised_sites:null) : null;
    const scopedCategories = form.role==="supervisor" ? (form.supervised_categories.length?form.supervised_categories:null) : null;

    if (form.password) {
      // Brand-new login — must go through the Edge Function since only it holds the service-role key.
      const { data: sessionData } = await supabase.auth.getSession();
      const token = sessionData?.session?.access_token;
      try {
        const res = await fetch("https://evwsdzqgvrwbjusjmrdc.supabase.co/functions/v1/create-user", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
          body: JSON.stringify({
            email: identifierType === "email" ? form.email : null,
            phone: identifierType === "phone" ? form.phone : null,
            password: form.password, name: form.name, role: form.role, site: form.site || null,
            department: form.department || null,
            supervised_sites: scopedSites, supervised_categories: scopedCategories,
            can_report_breakdowns: form.can_report_breakdowns, can_open_tickets: form.can_open_tickets,
          }),
        });
        const result = await res.json();
        if (!res.ok) { setError(result.error || "Failed to create account."); setSaving(false); return; }
        logAudit({ entityType: "user", entityId: result.email||form.email||form.phone, entityLabel: form.name, action: "created", performedBy: userRole?.name, performedByRole: userRole?.role, details: `Role: ${form.role}`, site: form.site||null });
      } catch { setError("Failed to reach account creation service."); setSaving(false); return; }
    } else {
      // No password — just updating an existing account's role/permissions.
      let record;
      const existingByEmail = users.find(u => u.email === form.email);
      if (identifierType === "phone") {
        const existing = users.find(u => u.phone === form.phone);
        if (!existing) { setError(t(lang,"noAccountForPhone")); setSaving(false); return; }
        record = { ...existing, name: form.name, role: form.role, site: form.site||null, department: form.department||null, supervised_sites: scopedSites, supervised_categories: scopedCategories, can_report_breakdowns: form.can_report_breakdowns, can_open_tickets: form.can_open_tickets };
      } else {
        record = { id: uid("USR"), email: form.email, phone: form.phone||null, name: form.name, role: form.role, site: form.site||null, department: form.department||null, supervised_sites: scopedSites, supervised_categories: scopedCategories, can_report_breakdowns: form.can_report_breakdowns, can_open_tickets: form.can_open_tickets };
      }
      const { error: err } = await supabase.from("user_roles").upsert([record], { onConflict: "email" });
      if (err) { setError(err.message); setSaving(false); return; }
      const prevUser = identifierType === "phone" ? users.find(u => u.phone === form.phone) : existingByEmail;
      const changeNotes = [];
      if (prevUser && prevUser.role !== form.role) changeNotes.push(`Role: ${prevUser.role} → ${form.role}`);
      if (prevUser && prevUser.can_report_breakdowns !== form.can_report_breakdowns) changeNotes.push(`Can report breakdowns: ${form.can_report_breakdowns}`);
      if (prevUser && prevUser.can_open_tickets !== form.can_open_tickets) changeNotes.push(`Can open tickets: ${form.can_open_tickets}`);
      logAudit({ entityType: "user", entityId: record.email||record.phone, entityLabel: record.name, action: prevUser?"updated":"created", performedBy: userRole?.name, performedByRole: userRole?.role, details: changeNotes.length?changeNotes.join(" · "):`Role: ${form.role}`, site: record.site||null });
    }
    setSuccess("✓"); resetForm(); setShowForm(false); loadUsers();
    setSaving(false);
  };
  const deleteUser = async (id) => {
    const target = users.find(u => u.id===id);
    await supabase.from("user_roles").delete().eq("id",id);
    setUsers(prev => prev.filter(u => u.id!==id));
    if (target) logAudit({ entityType: "user", entityId: target.email||target.phone||id, entityLabel: target.name, action: "deleted", performedBy: userRole?.name, performedByRole: userRole?.role, details: `Role: ${target.role}` });
  };
  const unlockUser = async (u) => {
    const { error: err } = await supabase.from("user_roles").update({ locked: false, failed_login_attempts: 0, locked_at: null }).eq("id", u.id);
    if (!err) {
      setUsers(prev => prev.map(x => x.id===u.id ? { ...x, locked: false, failed_login_attempts: 0, locked_at: null } : x));
      logAudit({ entityType: "user", entityId: u.email||u.phone||u.id, entityLabel: u.name, action: "updated", performedBy: userRole?.name, performedByRole: userRole?.role, details: "Account unlocked" });
    }
  };
  const startEdit = (u) => {
    setForm({ email: u.email||"", phone: u.phone||"", password: "", name: u.name||"", role: u.role||"operations", site: u.site||"", department: u.department||"", supervised_sites: u.supervised_sites||[], supervised_categories: u.supervised_categories||[], can_report_breakdowns: u.can_report_breakdowns !== false, can_open_tickets: u.can_open_tickets !== false });
    setIdentifierType(u.phone ? "phone" : "email");
    setShowForm(true);
  };
  const roleColor = (r) => ({ admin: C.accent, maintenance: C.blue, engineer: C.purple, supervisor: C.purple, operations: C.green, requester: C.yellow }[r]||C.muted);
  const roleIcon = (r) => ({ admin: "★", maintenance: "🔧", engineer: "🛠", supervisor: "👁", operations: "🏭", requester: "🧑‍💼" }[r]||"👤");

  return (
    <div>
      {showMatrix && <AuthorityMatrixModal onClose={() => setShowMatrix(false)} lang={lang} />}
      {authUser && <UserAuthoritiesModal user={authUser} onClose={() => setAuthUser(null)} lang={lang} />}
      <ErrBanner msg={error} onDismiss={() => setError(null)} />
      <OkBanner msg={success} onDismiss={() => setSuccess(null)} />
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20 }}>
        <div>
          <div style={{ fontSize: 15, fontWeight: 700, color: C.text, marginBottom: 4 }}>{t(lang,"userManagement")}</div>
          <div style={{ fontSize: 13, color: C.muted }}>{t(lang,"manageUsers")}</div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <Btn variant="secondary" onClick={() => setShowMatrix(true)}>📊 {t(lang,"authorityMatrix")}</Btn>
          <Btn onClick={() => setShowForm(v => !v)}>{t(lang,"addUser")}</Btn>
        </div>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12, marginBottom: 24 }}>
        {[["🧑‍💼",t(lang,"requesterRole"),"requester",t(lang,"requesterDesc"),C.yellow],["🏭",t(lang,"operationsRole"),"operations",t(lang,"operationsDesc"),C.green],["🔧",t(lang,"maintenancePersonnelRole"),"maintenance",t(lang,"maintenancePersonnelDesc"),C.blue],["👁",t(lang,"supervisorRole"),"supervisor",t(lang,"supervisorDesc"),C.purple],["🛠",t(lang,"engineerRole"),"engineer",t(lang,"engineerDesc"),C.purple],["★",t(lang,"adminRole"),"admin",t(lang,"adminDesc"),C.accent]].map(([icon,title,role,desc,color]) => (
          <div key={role} style={{ background: C.card, border: `1px solid ${color}44`, borderRadius: 8, padding: 14 }}>
            <div style={{ fontSize: 18, marginBottom: 6 }}>{icon}</div>
            <div style={{ fontSize: 13, fontWeight: 700, color }}>{title}</div>
            <div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>{desc}</div>
          </div>
        ))}
      </div>
      {showForm && (
        <div style={{ background: C.card, border: `1px solid ${C.accent}44`, borderRadius: 10, padding: 20, marginBottom: 20 }}>
          <div style={{ color: C.accent, fontWeight: 700, marginBottom: 14, fontSize: 13, textTransform: "uppercase" }}>{t(lang,"addUpdateUser")}</div>
          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t(lang,"identifierType")}</div>
            <div style={{ display: "flex", gap: 8 }}>
              {["email","phone"].map(m => (
                <button key={m} onClick={() => setIdentifierType(m)} style={{ background: identifierType===m?C.accent:C.surface, color: identifierType===m?"#fff":C.muted, border: `1px solid ${identifierType===m?C.accent:C.border}`, borderRadius: 6, padding: "8px 16px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
                  {m==="email"?t(lang,"email"):t(lang,"phone")}
                </button>
              ))}
            </div>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
            {identifierType === "phone"
              ? <Input label={t(lang,"phone")} value={form.phone} onChange={f("phone")} type="tel" placeholder="01012345678" />
              : <Input label={t(lang,"email")} value={form.email} onChange={f("email")} type="email" />}
            <Input label={t(lang,"fullName")} value={form.name} onChange={f("name")} />
            <Sel label={t(lang,"role")} value={form.role} onChange={f("role")} options={["requester","operations","maintenance","supervisor","engineer","admin"]} />
            <Sel label={t(lang,"defaultSite")} value={form.site||"— Select Site —"} onChange={f("site")} options={["— Select Site —",...sites.filter(s => s !== "— Select Site —")]} />
            <Input label={t(lang,"department")} value={form.department} onChange={f("department")} placeholder={t(lang,"departmentPlaceholder")} />
          </div>
          <div style={{ marginTop: 12 }}>
            <Input label={t(lang,"password")} value={form.password} onChange={f("password")} type="password" />
            <div style={{ fontSize: 11, color: C.muted, marginTop: 4 }}>{t(lang,"newAccountPasswordHint")}</div>
          </div>
          <div style={{ marginTop: 14, display: "flex", gap: 20, flexWrap: "wrap" }}>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: C.subtle, cursor: "pointer" }}>
              <input type="checkbox" checked={form.can_report_breakdowns} onChange={e => f("can_report_breakdowns")(e.target.checked)} />
              {t(lang,"canReportBreakdowns")}
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: C.subtle, cursor: "pointer" }}>
              <input type="checkbox" checked={form.can_open_tickets} onChange={e => f("can_open_tickets")(e.target.checked)} />
              {t(lang,"canOpenTickets")}
            </label>
          </div>
          {form.role === "supervisor" && (
            <div style={{ marginTop: 14, background: C.surface, border: `1px solid ${C.purple}33`, borderRadius: 8, padding: 14 }}>
              <div style={{ fontSize: 12, color: C.purple, fontWeight: 700, marginBottom: 4, textTransform: "uppercase" }}>{t(lang,"supervisedSites")} / {t(lang,"supervisedCategories")}</div>
              <div style={{ fontSize: 11, color: C.muted, marginBottom: 10 }}>{t(lang,"scopeNote")}</div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
                <div>
                  <div style={{ fontSize: 11, color: C.muted, marginBottom: 6 }}>{t(lang,"supervisedSites")}</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 150, overflowY: "auto" }}>
                    {sites.filter(s => s !== "— Select Site —").map(s => (
                      <label key={s} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: C.subtle, cursor: "pointer" }}>
                        <input type="checkbox" checked={form.supervised_sites.includes(s)} onChange={e => {
                          setForm(p => ({ ...p, supervised_sites: e.target.checked ? [...p.supervised_sites, s] : p.supervised_sites.filter(x => x !== s) }));
                        }} />
                        {s}
                      </label>
                    ))}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: C.muted, marginBottom: 6 }}>{t(lang,"supervisedCategories")}</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 150, overflowY: "auto" }}>
                    {["MHE","HVAC","Fire Alarm & Suppression","Electrical","Plumbing","Civil & Structural","Security Systems","Lighting","General Maintenance"].map(c => (
                      <label key={c} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: C.subtle, cursor: "pointer" }}>
                        <input type="checkbox" checked={form.supervised_categories.includes(c)} onChange={e => {
                          setForm(p => ({ ...p, supervised_categories: e.target.checked ? [...p.supervised_categories, c] : p.supervised_categories.filter(x => x !== c) }));
                        }} />
                        {c}
                      </label>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}
          <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
            <Btn onClick={submit} disabled={saving}>{saving?(form.password?t(lang,"creatingAccount"):t(lang,"saving")):t(lang,"saveUser")}</Btn>
            <Btn variant="secondary" onClick={() => { setShowForm(false); resetForm(); }}>{t(lang,"cancel")}</Btn>
          </div>
        </div>
      )}
      {loading ? <Spinner lang={lang} /> : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))", gap: 12 }}>
          {users.map(u => (
            <div key={u.id} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 18 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 12 }}>
                <div><div style={{ fontSize: 15, fontWeight: 700, color: C.text }}>{u.name}</div><div style={{ fontSize: 12, color: C.muted, marginTop: 2 }}>{u.phone ? `📱 ${u.phone}` : u.email}</div></div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: "flex-end" }}>
                  <span style={{ background: roleColor(u.role)+"22", color: roleColor(u.role), border: `1px solid ${roleColor(u.role)}44`, borderRadius: 4, padding: "3px 10px", fontSize: 12, fontWeight: 700, textTransform: "uppercase" }}>{roleIcon(u.role)} {u.role}</span>
                  {u.locked && <Badge label={`🔒 ${t(lang,"accountLocked")}`} color={C.red} />}
                </div>
              </div>
              {u.site && <div style={{ fontSize: 12, color: C.muted, marginBottom: 4 }}>📍 {u.site}</div>}
              {u.department && <div style={{ fontSize: 12, color: C.muted, marginBottom: 8 }}>🏢 {u.department}</div>}
              {u.role === "supervisor" && (
                <div style={{ fontSize: 11, color: C.purple, marginBottom: 12 }}>
                  {u.supervised_sites?.length ? `🏭 ${u.supervised_sites.join(", ")}` : `🏭 ${t(lang,"allSitesScope")}`}<br/>
                  {u.supervised_categories?.length ? `🔧 ${u.supervised_categories.join(", ")}` : `🔧 ${t(lang,"allCategoriesScope")}`}
                </div>
              )}
              <div style={{ display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
                <span style={{ fontSize: 11, color: u.can_report_breakdowns!==false?C.green:C.muted }}>{u.can_report_breakdowns!==false?"✅":"🚫"} {t(lang,"canReportBreakdowns")}</span>
                <span style={{ fontSize: 11, color: u.can_open_tickets!==false?C.green:C.muted }}>{u.can_open_tickets!==false?"✅":"🚫"} {t(lang,"canOpenTickets")}</span>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <Btn small variant="secondary" onClick={() => startEdit(u)}>{t(lang,"edit")}</Btn>
                <Btn small variant="secondary" onClick={() => setAuthUser(u)}>📋 {t(lang,"authorities")}</Btn>
                {u.locked && <Btn small color={C.green} onClick={() => unlockUser(u)}>🔓 {t(lang,"unlock")}</Btn>}
                <Btn small variant="danger" onClick={() => deleteUser(u.id)}>{t(lang,"remove")}</Btn>
              </div>
            </div>
          ))}
          {users.length===0 && <div style={{ color: C.muted, fontSize: 13 }}>{t(lang,"noUsersRegistered")}</div>}
        </div>
      )}
    </div>
  );
}
function SiteLayoutModal({ site, onClose, lang, userRole }) {
  const [layout, setLayout] = useState(null);
  const [points, setPoints] = useState([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState(null);
  const [pendingPoint, setPendingPoint] = useState(null);
  const [pinLabel, setPinLabel] = useState("");

  useEffect(() => { load(); }, []);
  const load = async () => {
    setLoading(true);
    const { data: l } = await supabase.from("site_layouts").select("*").eq("site", site).maybeSingle();
    setLayout(l || null);
    if (l) {
      const { data: p } = await supabase.from("site_layout_points").select("*").eq("site_layout_id", l.id);
      setPoints(p || []);
    } else setPoints([]);
    setLoading(false);
  };

  const uploadImage = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    setUploading(true); setError(null);
    try {
      let uploadFile = file;
      let fileName = file.name;
      if (file.type === "application/pdf") {
        const blob = await pdfFirstPageToPngBlob(file);
        if (!blob) { setError("Could not read that PDF."); setUploading(false); return; }
        fileName = file.name.replace(/\.pdf$/i, "") + ".png";
        uploadFile = new File([blob], fileName, { type: "image/png" });
      }
      const layoutId = layout?.id || uid("LAY");
      const path = `site-layouts/${site}/${Date.now()}-${fileName}`;
      const { error: upErr } = await supabase.storage.from("asset-documents").upload(path, uploadFile);
      if (upErr) { setError(upErr.message); setUploading(false); return; }
      const record = { id: layoutId, site, file_name: fileName, file_path: path, uploaded_by: userRole?.name || null };
      const { error: err } = await supabase.from("site_layouts").upsert([record], { onConflict: "site" });
      if (err) { setError(err.message); setUploading(false); return; }
      setLayout(record);
    } catch (ex) {
      setError(ex.message || "Failed to process that file.");
    }
    setUploading(false);
  };

  const imageUrl = layout ? supabase.storage.from("asset-documents").getPublicUrl(layout.file_path).data.publicUrl : null;

  const handleImageClick = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x_pct = ((e.clientX - rect.left) / rect.width) * 100;
    const y_pct = ((e.clientY - rect.top) / rect.height) * 100;
    setPendingPoint({ x_pct, y_pct });
    setPinLabel("");
  };

  const savePin = async () => {
    if (!pinLabel.trim() || !pendingPoint || !layout) return;
    const record = { id: uid("SLP"), site_layout_id: layout.id, label: pinLabel.trim(), x_pct: pendingPoint.x_pct, y_pct: pendingPoint.y_pct };
    const { error: err } = await supabase.from("site_layout_points").insert([record]);
    if (err) { setError(err.message); return; }
    setPoints(prev => [...prev, record]);
    setPendingPoint(null); setPinLabel("");
  };

  const deletePin = async (id) => {
    await supabase.from("site_layout_points").delete().eq("id", id);
    setPoints(prev => prev.filter(p => p.id !== id));
  };

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 1000, padding: 16, overflowY: "auto" }}>
      <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, width: "100%", maxWidth: 760, marginTop: 20, marginBottom: 20 }}>
        <div style={{ padding: "20px 24px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
          <div style={{ fontSize: 17, fontWeight: 700, color: C.text }}>🗺 {t(lang,"siteLayout")} — {site}</div>
          <button onClick={onClose} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 6, color: C.muted, cursor: "pointer", fontSize: 18, padding: "2px 10px" }}>✕</button>
        </div>
        <div style={{ padding: 24 }}>
          <ErrBanner msg={error} onDismiss={() => setError(null)} />
          {loading ? <Spinner lang={lang} /> : (
            <>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 8, background: C.accent, color: "#fff", borderRadius: 6, padding: "8px 16px", fontSize: 13, fontWeight: 700, cursor: uploading?"not-allowed":"pointer", opacity: uploading?0.7:1, marginBottom: 8 }}>
                {uploading ? "⏳..." : `📤 ${layout ? t(lang,"replaceLayout") : t(lang,"uploadLayout")}`}
                <input type="file" accept="image/*,application/pdf" onChange={uploadImage} style={{ display: "none" }} disabled={uploading} />
              </label>
              <div style={{ fontSize: 11, color: C.muted, marginBottom: 16 }}>{t(lang,"layoutFileHint")}</div>
              {!layout ? (
                <div style={{ textAlign: "center", padding: 32, color: C.muted, fontSize: 13, border: `2px dashed ${C.border}`, borderRadius: 10 }}>{t(lang,"noLayoutYet")}</div>
              ) : (
                <div>
                  <div style={{ fontSize: 12, color: C.muted, marginBottom: 8 }}>{t(lang,"addPin")}</div>
                  <div style={{ position: "relative", display: "inline-block", maxWidth: "100%", border: `1px solid ${C.border}`, borderRadius: 8, overflow: "hidden", cursor: "crosshair" }} onClick={handleImageClick}>
                    <img src={imageUrl} alt={site} style={{ display: "block", maxWidth: "100%", maxHeight: 420, pointerEvents: "none" }} />
                    {points.map(p => (
                      <div key={p.id} title={p.label} style={{ position: "absolute", left: `${p.x_pct}%`, top: `${p.y_pct}%`, transform: "translate(-50%,-50%)", width: 22, height: 22, borderRadius: "50%", border: "2px solid #fff", background: C.red }} />
                    ))}
                    {pendingPoint && (
                      <div style={{ position: "absolute", left: `${pendingPoint.x_pct}%`, top: `${pendingPoint.y_pct}%`, transform: "translate(-50%,-50%)", width: 22, height: 22, borderRadius: "50%", border: "2px solid #fff", background: C.accent }} />
                    )}
                  </div>
                  {pendingPoint && (
                    <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                      <input autoFocus value={pinLabel} onChange={e => setPinLabel(e.target.value)} placeholder={t(lang,"pinLabel")} onKeyDown={e => e.key==="Enter" && savePin()}
                        style={{ flex: 1, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "8px 12px", color: C.text, fontSize: 13 }} />
                      <Btn small onClick={savePin} disabled={!pinLabel.trim()}>{t(lang,"save")}</Btn>
                      <Btn small variant="secondary" onClick={() => { setPendingPoint(null); setPinLabel(""); }}>{t(lang,"cancel")}</Btn>
                    </div>
                  )}
                  {points.length>0 && (
                    <div style={{ marginTop: 16, display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {points.map(p => (
                        <div key={p.id} style={{ display: "flex", alignItems: "center", gap: 6, background: C.surface, borderRadius: 6, padding: "4px 10px", fontSize: 12, color: C.subtle }}>
                          📍 {p.label}
                          <button onClick={() => deletePin(p.id)} title={t(lang,"deletePin")} style={{ background: "none", border: "none", color: C.red, cursor: "pointer", fontSize: 12 }}>✕</button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
function SitesManagement({ sites, setSites, lang, userRole, isAdmin }) {
  const [newName, setNewName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [renameId, setRenameId] = useState(null);
  const [renameValue, setRenameValue] = useState("");
  const [layoutSite, setLayoutSite] = useState(null);
  const [docsSite, setDocsSite] = useState(null);
  const [docAlerts, setDocAlerts] = useState({}); // site -> { expired, expiringSoon }

  useEffect(() => { loadDocAlerts(); }, []);
  const loadDocAlerts = async () => {
    const soonStr = new Date(Date.now()+30*24*60*60*1000).toISOString().split("T")[0];
    const { data } = await supabase.from("site_documents").select("site, expiry_date").not("expiry_date", "is", null);
    const alerts = {};
    (data||[]).forEach(d => {
      if (!alerts[d.site]) alerts[d.site] = { expired: 0, expiringSoon: 0 };
      if (d.expiry_date < TODAY) alerts[d.site].expired++;
      else if (d.expiry_date <= soonStr) alerts[d.site].expiringSoon++;
    });
    setDocAlerts(alerts);
  };

  const addSite = async () => {
    const name = newName.trim();
    if (!name) return;
    setSaving(true); setError(null);
    const { data, error: err } = await supabase.from("sites").insert([{ name }]).select().single();
    if (err) { setError(err.code === "23505" ? t(lang,"duplicateSiteName") : err.message); }
    else { setSites(prev => [...prev, data].sort(byNameNatural)); setNewName(""); }
    setSaving(false);
  };

  const toggleActive = async (site) => {
    const { error: err } = await supabase.from("sites").update({ active: !site.active }).eq("id", site.id);
    if (!err) setSites(prev => prev.map(s => s.id === site.id ? { ...s, active: !site.active } : s));
  };

  const saveRename = async (site) => {
    const name = renameValue.trim();
    if (!name || name === site.name) { setRenameId(null); return; }
    const { error: err } = await supabase.from("sites").update({ name }).eq("id", site.id);
    if (err) { setError(err.code === "23505" ? t(lang,"duplicateSiteName") : err.message); }
    else { setSites(prev => prev.map(s => s.id === site.id ? { ...s, name } : s).sort(byNameNatural)); setRenameId(null); }
  };

  return (
    <div>
      {layoutSite && <SiteLayoutModal site={layoutSite} onClose={() => setLayoutSite(null)} lang={lang} userRole={userRole} />}
      {docsSite && <SiteDocumentsModal site={docsSite} onClose={() => { setDocsSite(null); loadDocAlerts(); }} lang={lang} userRole={userRole} isAdmin={isAdmin} />}
      <ErrBanner msg={error} onDismiss={() => setError(null)} />
      <div style={{ marginBottom: 20 }}>
        <div style={{ fontSize: 15, fontWeight: 700, color: C.text, marginBottom: 4 }}>{t(lang,"sitesManagement")}</div>
        <div style={{ fontSize: 13, color: C.muted }}>{t(lang,"manageSites")}</div>
      </div>
      <div style={{ display: "flex", gap: 8, marginBottom: 20 }}>
        <input value={newName} onChange={e => setNewName(e.target.value)} placeholder={t(lang,"siteNamePlaceholder")}
          onKeyDown={e => e.key === "Enter" && addSite()}
          style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "9px 12px", color: C.text, fontSize: 13, flex: "1 1 220px" }} />
        <Btn onClick={addSite} disabled={saving || !newName.trim()}>{t(lang,"addSite")}</Btn>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: 10 }}>
        {sites.map(s => (
          <div key={s.id} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 14, opacity: s.active ? 1 : 0.55 }}>
            {renameId === s.id ? (
              <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
                <input value={renameValue} onChange={e => setRenameValue(e.target.value)} onKeyDown={e => e.key === "Enter" && saveRename(s)}
                  style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "6px 8px", color: C.text, fontSize: 13, flex: 1 }} autoFocus />
              </div>
            ) : (
              <div style={{ fontSize: 14, fontWeight: 700, color: C.text, marginBottom: 8 }}>{s.name}</div>
            )}
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 10, display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
              {s.active ? t(lang,"active") : t(lang,"inactiveStatus")}
              {docAlerts[s.name]?.expired>0 && <Badge label={`${docAlerts[s.name].expired} ${t(lang,"expired")}`} color={C.red} />}
              {docAlerts[s.name]?.expiringSoon>0 && <Badge label={`${docAlerts[s.name].expiringSoon} ${t(lang,"expiringSoon")}`} color={C.yellow} />}
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {renameId === s.id ? (
                <>
                  <Btn small onClick={() => saveRename(s)} color={C.blue}>{t(lang,"save")}</Btn>
                  <Btn small variant="secondary" onClick={() => setRenameId(null)}>{t(lang,"cancel")}</Btn>
                </>
              ) : (
                <Btn small onClick={() => { setRenameId(s.id); setRenameValue(s.name); }} color={C.blue}>{t(lang,"edit")}</Btn>
              )}
              <Btn small variant={s.active ? "danger" : "secondary"} onClick={() => toggleActive(s)}>
                {s.active ? t(lang,"deactivate") : t(lang,"activate")}
              </Btn>
              <Btn small variant="secondary" onClick={() => setLayoutSite(s.name)}>🗺 {t(lang,"siteLayout")}</Btn>
              <Btn small variant="secondary" onClick={() => setDocsSite(s.name)}>📁 {t(lang,"siteDocuments")}</Btn>
            </div>
          </div>
        ))}
        {sites.length===0 && <div style={{ color: C.muted, fontSize: 13 }}>{t(lang,"noSitesRegistered")}</div>}
      </div>
      <div style={{ fontSize: 11, color: C.muted, marginTop: 16 }}>
        ⚠️ Renaming a site only affects new entries — assets, work orders, and reports already assigned to the old name will keep showing the old name.
      </div>
    </div>
  );
}

const AUDIT_ENTITY_LABELS = { user: "User", asset: "Asset", work_order: "Work Order", maintenance_log: "Maintenance Log", breakdown: "Breakdown", issue: "Issue", ticket: "Ticket", checklist_execution: "Checklist", purchase_order: "Purchase Order", stock_adjustment: "Stock Adjustment", site_document: "Site Document" };
const AUDIT_ACTION_COLOR = (a) => ({ created: C.green, updated: C.blue, deleted: C.red, status_changed: C.accent, approved: C.green, rejected: C.red, closed: C.green, generated: C.blue, uploaded: C.purple }[a] || C.muted);

function AuditTrail({ lang, sites }) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [entityFilter, setEntityFilter] = useState("All");
  const [actionFilter, setActionFilter] = useState("All");
  const [siteFilter, setSiteFilter] = useState("All");
  const [userFilter, setUserFilter] = useState("All");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [search, setSearch] = useState("");

  useEffect(() => { loadRows(); }, []);
  const loadRows = async () => {
    setLoading(true);
    const { data } = await supabase.from("audit_log").select("*").order("created_at", { ascending: false }).limit(1000);
    setRows(data || []);
    setLoading(false);
  };

  const entityOptions = [...new Set(rows.map(r => r.entity_type))].sort();
  const actionOptions = [...new Set(rows.map(r => r.action))].sort();
  const userOptions = [...new Set(rows.map(r => r.performed_by).filter(Boolean))].sort();

  const filtered = rows
    .filter(r => entityFilter==="All" || r.entity_type===entityFilter)
    .filter(r => actionFilter==="All" || r.action===actionFilter)
    .filter(r => siteFilter==="All" || r.site===siteFilter)
    .filter(r => userFilter==="All" || r.performed_by===userFilter)
    .filter(r => !fromDate || r.created_at >= fromDate)
    .filter(r => !toDate || r.created_at <= `${toDate}T23:59:59`)
    .filter(r => !search.trim() || [r.entity_label, r.details, r.performed_by].filter(Boolean).some(v => v.toLowerCase().includes(search.trim().toLowerCase())));

  const exportPDF = () => {
    applyPlugin(jsPDF);
    const doc = new jsPDF();
    doc.setFillColor(249,115,22); doc.rect(0,0,220,28,"F"); doc.setTextColor(255,255,255); doc.setFontSize(18); doc.setFont("helvetica","bold"); doc.text("FACILITY COMMAND",14,12); doc.setFontSize(10); doc.setFont("helvetica","normal"); doc.text("Audit Trail",14,20); doc.text(`Generated: ${new Date().toLocaleString("en-GB")}${fromDate?` · From: ${fromDate}`:""}${toDate?` · To: ${toDate}`:""}`,14,26);
    doc.setTextColor(0,0,0);
    doc.autoTable({
      startY: 34,
      head: [["Date/Time","Entity","Action","Performed By (Role)","Details","Site"]],
      body: filtered.map(r => [fmtDateTime(r.created_at), `${AUDIT_ENTITY_LABELS[r.entity_type]||r.entity_type}${r.entity_label?`: ${r.entity_label}`:""}`, r.action, `${r.performed_by||"—"}${r.performed_by_role?` (${r.performed_by_role})`:""}`, r.details||"—", r.site||"—"]),
      headStyles: { fillColor: [249,115,22], textColor: 255 }, alternateRowStyles: { fillColor: [245,245,245] }, margin: { left: 14, right: 14 }, styles: { fontSize: 7 },
    });
    doc.save(`Audit_Trail_${TODAY}.pdf`);
  };

  const exportExcel = () => {
    const wb = XLSX.utils.book_new();
    const data = filtered.map(r => ({ "Date/Time": fmtDateTime(r.created_at), "Entity Type": AUDIT_ENTITY_LABELS[r.entity_type]||r.entity_type, "Entity": r.entity_label||"—", "Action": r.action, "Performed By": r.performed_by||"—", "Role": r.performed_by_role||"—", "Details": r.details||"—", "Site": r.site||"—" }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(data), "Audit Trail");
    XLSX.writeFile(wb, `Audit_Trail_${TODAY}.xlsx`);
  };

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <div style={{ fontSize: 15, fontWeight: 700, color: C.text, marginBottom: 4 }}>📜 {t(lang,"auditTrail")}</div>
        <div style={{ fontSize: 13, color: C.muted }}>{t(lang,"auditTrailHint")}</div>
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 18, alignItems: "center" }}>
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder={t(lang,"search")||"Search"} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 12px", color: C.text, fontSize: 13, flex: "1 1 180px" }} />
        <select value={entityFilter} onChange={e => setEntityFilter(e.target.value)} style={{ background: C.card, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 12 }}>
          <option value="All">{t(lang,"all")} Types</option>
          {entityOptions.map(e => <option key={e} value={e}>{AUDIT_ENTITY_LABELS[e]||e}</option>)}
        </select>
        <select value={actionFilter} onChange={e => setActionFilter(e.target.value)} style={{ background: C.card, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 12 }}>
          <option value="All">{t(lang,"all")} Actions</option>
          {actionOptions.map(a => <option key={a} value={a}>{a}</option>)}
        </select>
        <select value={userFilter} onChange={e => setUserFilter(e.target.value)} style={{ background: C.card, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 12 }}>
          <option value="All">{t(lang,"all")} Users</option>
          {userOptions.map(u => <option key={u} value={u}>{u}</option>)}
        </select>
        <select value={siteFilter} onChange={e => setSiteFilter(e.target.value)} style={{ background: C.card, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: "7px 10px", fontSize: 12 }}>
          <option value="All">{t(lang,"all")} {t(lang,"site")}</option>
          {(sites||[]).filter(s => s !== "— Select Site —").map(s => <option key={s} value={s}>{s}</option>)}
        </select>
        <input type="date" value={fromDate} onChange={e => setFromDate(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "6px 10px", color: C.text, fontSize: 12 }} />
        <input type="date" value={toDate} onChange={e => setToDate(e.target.value)} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "6px 10px", color: C.text, fontSize: 12 }} />
        <button onClick={exportExcel} disabled={filtered.length===0} style={{ background: C.green+"22", color: C.green, border: `1px solid ${C.green}44`, borderRadius: 6, padding: "8px 16px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>{t(lang,"exportExcel")}</button>
        <button onClick={exportPDF} disabled={filtered.length===0} style={{ background: C.red+"22", color: C.red, border: `1px solid ${C.red}44`, borderRadius: 6, padding: "8px 16px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>📄 {t(lang,"exportPDF")}</button>
      </div>
      {loading ? <Spinner lang={lang} /> : filtered.length===0 ? (
        <div style={{ textAlign: "center", padding: 40, color: C.muted, fontSize: 13 }}>{t(lang,"noAuditEntriesFound")}</div>
      ) : (
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 16, overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
            <thead><tr style={{ borderBottom: `1px solid ${C.border}` }}>
              {[t(lang,"date"),"Entity","Action",t(lang,"performedBy"),t(lang,"descriptionNotes"),t(lang,"site")].map(h => <th key={h} style={{ textAlign: "left", padding: "8px 10px", fontSize: 10, color: C.muted, fontWeight: 600, textTransform: "uppercase" }}>{h}</th>)}
            </tr></thead>
            <tbody>
              {filtered.slice(0,300).map((r,i) => (
                <tr key={r.id} style={{ borderBottom: `1px solid ${C.border}22`, background: i%2===0?"transparent":C.surface+"44" }}>
                  <td style={{ padding: "8px 10px", color: C.subtle, whiteSpace: "nowrap" }}>{fmtDateTime(r.created_at)}</td>
                  <td style={{ padding: "8px 10px", color: C.text, fontWeight: 600 }}>{AUDIT_ENTITY_LABELS[r.entity_type]||r.entity_type}{r.entity_label?<div style={{ fontSize: 11, color: C.muted, fontWeight: 400 }}>{r.entity_label}</div>:null}</td>
                  <td style={{ padding: "8px 10px" }}><Badge label={r.action} color={AUDIT_ACTION_COLOR(r.action)} /></td>
                  <td style={{ padding: "8px 10px", color: C.subtle }}>{r.performed_by||"—"}{r.performed_by_role?<div style={{ fontSize: 11, color: C.muted }}>{r.performed_by_role}</div>:null}</td>
                  <td style={{ padding: "8px 10px", color: C.subtle }}>{r.details||"—"}</td>
                  <td style={{ padding: "8px 10px", color: C.subtle }}>{r.site||"—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [session, setSession] = useState(null); const [authLoading, setAuthLoading] = useState(true);
  const [userRole, setUserRole] = useState({ role: "operations", name: "", site: "", language: "en" });
  const [lang, setLang] = useState("en");
  const [tab, setTab] = useState(null);
  const [workOrders, setWorkOrders] = useState([]); const [assets, setAssets] = useState([]); const [vendors, setVendors] = useState([]); const [issues, setIssues] = useState([]);
  const [sites, setSites] = useState([]);
  const [technicians, setTechnicians] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [showNotifications, setShowNotifications] = useState(false);
  const [loading, setLoading] = useState({ workOrders: true, assets: true, vendors: true });
  const [globalError, setGlobalError] = useState(null);
  const isAdmin = session?.user?.email === ADMIN_EMAIL || userRole.role === "admin";
  const isSupervisor = userRole.role === "supervisor" || userRole.role === "engineer" || isAdmin;
  const isMaintenance = userRole.role === "maintenance" || userRole.role === "engineer" || userRole.role === "supervisor" || isAdmin;
  const isEngineer = userRole.role === "engineer" || isAdmin;

  useEffect(() => {
    supabase.auth.getSession().then(({ data: { session } }) => { setSession(session); setAuthLoading(false); });
    supabase.auth.onAuthStateChange((_e, session) => { setSession(session); setAuthLoading(false); });
  }, []);

  useEffect(() => {
    if (session) {
      supabase.from("user_roles").select("*").eq("email", session.user.email).single().then(({ data }) => {
        if (data) { setUserRole(data); const l = data.language || "en"; setLang(l); document.dir = l === "ar" ? "rtl" : "ltr"; }
        else setUserRole({ role: session.user.email === ADMIN_EMAIL ? "admin" : "operations", name: session.user.email, site: "", language: "en" });
      });
    }
  }, [session]);

  // Auto sign-out after 15 minutes of inactivity, with a 60s warning first.
  const [idleWarning, setIdleWarning] = useState(false);
  useEffect(() => {
    if (!session) { setIdleWarning(false); return; }
    const IDLE_LIMIT_MS = 15 * 60 * 1000;
    const WARNING_MS = 60 * 1000;
    let lastActivity = Date.now();
    const bump = () => { lastActivity = Date.now(); setIdleWarning(false); };
    const events = ["mousemove","keydown","mousedown","click","scroll","touchstart"];
    events.forEach(e => window.addEventListener(e, bump, { passive: true }));
    const interval = setInterval(() => {
      const elapsed = Date.now() - lastActivity;
      if (elapsed >= IDLE_LIMIT_MS) { supabase.auth.signOut(); }
      else if (elapsed >= IDLE_LIMIT_MS - WARNING_MS) { setIdleWarning(true); }
    }, 1000);
    return () => { events.forEach(e => window.removeEventListener(e, bump)); clearInterval(interval); };
  }, [session]);

  const toggleLanguage = async () => {
    const newLang = lang === "en" ? "ar" : "en";
    setLang(newLang);
    setTab(null); // reset tab to prevent mismatch
    document.dir = newLang === "ar" ? "rtl" : "ltr";
    if (session) {
      await supabase.from("user_roles").update({ language: newLang }).eq("email", session.user.email);
      setUserRole(prev => ({ ...prev, language: newLang }));
    }
  };

  const load = useCallback(async () => {
    setLoading({ workOrders: true, assets: true, vendors: true });
    const [woRes, astRes, vndRes, issRes, siteRes, techRes] = await Promise.all([
      supabase.from("work_orders").select("*").order("due", { ascending: true }),
      supabase.from("assets").select("*").order("name", { ascending: true }),
      supabase.from("vendors").select("*").order("name", { ascending: true }),
      supabase.from("issue_reports").select("*").order("reported_at", { ascending: false }),
      supabase.from("sites").select("*").order("name", { ascending: true }),
      supabase.from("user_roles").select("name,role").in("role", ["maintenance","engineer"]).order("name", { ascending: true }),
    ]);
    if (woRes.error||astRes.error||vndRes.error) { setGlobalError("Failed to load data."); }
    else { setWorkOrders(woRes.data||[]); setAssets(astRes.data||[]); setVendors(vndRes.data||[]); setIssues(issRes.data||[]); }
    // sites table may not exist yet if the Phase 1 migration hasn't been run — fall back silently.
    setSites(siteRes.error ? [] : (siteRes.data||[]).sort(byNameNatural));
    setTechnicians(techRes.error ? [] : (techRes.data||[]));
    setLoading({ workOrders: false, assets: false, vendors: false });
  }, []);

  useEffect(() => { if (session) load(); }, [session, load]);

  const loadNotifications = useCallback(async () => {
    if (!userRole.name) return;
    const { data, error: err } = await supabase.from("notifications").select("*").eq("recipient", userRole.name).order("created_at", { ascending: false }).limit(30);
    if (!err) setNotifications(data||[]);
  }, [userRole.name]);

  useEffect(() => { if (session && userRole.name) loadNotifications(); }, [session, userRole.name, loadNotifications]);

  const markNotificationRead = async (id) => {
    await supabase.from("notifications").update({ read: true }).eq("id", id);
    setNotifications(prev => prev.map(n => n.id===id ? { ...n, read: true } : n));
  };
  const markAllNotificationsRead = async () => {
    const unreadIds = notifications.filter(n => !n.read).map(n => n.id);
    if (!unreadIds.length) return;
    await supabase.from("notifications").update({ read: true }).in("id", unreadIds);
    setNotifications(prev => prev.map(n => ({ ...n, read: true })));
  };
  const unreadNotifCount = notifications.filter(n => !n.read).length;
  const signOut = async () => { await supabase.auth.signOut(); setSession(null); };

  if (authLoading) return <div style={{ minHeight: "100vh", background: C.bg, display: "flex", alignItems: "center", justifyContent: "center", color: C.muted }}>Loading...</div>;
  if (!session) return <LoginScreen lang={lang} />;

  const siteNames = sites.length ? ["— Select Site —", ...sites.filter(s => s.active).map(s => s.name)] : DEFAULT_SITES;

  const roleColor = { admin: C.accent, maintenance: C.blue, engineer: C.purple, operations: C.green, requester: C.yellow }[userRole.role] || C.muted;
  const roleIcon = { admin: "★", maintenance: "🔧", engineer: "🛠", operations: "🏭", requester: "🧑‍💼" }[userRole.role] || "👤";
  const roleLabel = { admin: t(lang,"adminRole"), maintenance: t(lang,"maintenancePersonnelRole"), engineer: t(lang,"engineerRole"), supervisor: t(lang,"supervisorRole"), operations: t(lang,"operationsRole"), requester: t(lang,"requesterRole") }[userRole.role] || userRole.role;

  const tabs = [
    t(lang,"overview"),
    t(lang,"breakdownsAndIssues"),
    t(lang,"tickets"),
    ...(isSupervisor ? [t(lang,"pendingApprovalsSection")] : []),
    ...(userRole.role === "maintenance" || userRole.role === "engineer" ? [t(lang,"mySubmissions")] : []),
    ...(isMaintenance ? [t(lang,"workOrders")] : []),
    ...(isSupervisor ? [t(lang,"assets"), t(lang,"vendors"), t(lang,"pmPlanner"), t(lang,"reports")] : []),
    ...(isMaintenance ? [t(lang,"calendar")] : []),
    ...(isEngineer ? [t(lang,"insurance"), t(lang,"purchaseOrders")] : []),
    ...(isSupervisor ? [t(lang,"partsCatalogMgmt")] : []),
    ...(isAdmin ? [t(lang,"users"), t(lang,"sitesManagement"), t(lang,"auditTrail")] : []),
  ];
  const activeTab = tab || tabs[0];

  return (
    <div style={{ minHeight: "100vh", background: C.bg, fontFamily: "'DM Sans', sans-serif", color: C.text }}>
      {idleWarning && (
        <div style={{ position: "fixed", inset: 0, background: "#000000cc", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 3000, padding: 16 }}>
          <div style={{ background: C.card, border: `2px solid ${C.yellow}44`, borderRadius: 12, padding: 28, maxWidth: 400, textAlign: "center" }}>
            <div style={{ fontSize: 32, marginBottom: 10 }}>⏳</div>
            <div style={{ fontSize: 16, fontWeight: 700, color: C.text, marginBottom: 8 }}>{t(lang,"sessionExpiringTitle")}</div>
            <div style={{ fontSize: 13, color: C.muted, marginBottom: 20 }}>{t(lang,"sessionExpiringBody")}</div>
            <Btn onClick={() => setIdleWarning(false)} color={C.accent}>{t(lang,"staySignedIn")}</Btn>
          </div>
        </div>
      )}
      <div style={{ background: C.surface, borderBottom: `1px solid ${C.border}`, padding: "0 16px" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", minHeight: 58, flexWrap: "wrap", gap: 8, padding: "8px 0" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <div style={{ background: C.accent, borderRadius: 8, width: 34, height: 34, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 18 }}>🏭</div>
            <div>
              <div style={{ fontFamily: "monospace", fontSize: 16, letterSpacing: 2, color: C.text, fontWeight: 800 }}>{t(lang,"appName")}</div>
              <div style={{ fontSize: 9, color: C.muted }}>{t(lang,"appSub")}</div>
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button onClick={load} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "5px 10px", color: C.muted, cursor: "pointer", fontSize: 12 }}>{t(lang,"refresh")}</button>
            <button onClick={toggleLanguage} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "5px 10px", color: C.text, cursor: "pointer", fontSize: 12, fontWeight: 700 }}>
              {lang === "en" ? "🇸🇦 العربية" : "🇬🇧 English"}
            </button>
            <div style={{ position: "relative" }}>
              <button onClick={() => setShowNotifications(v => !v)} style={{ position: "relative", background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "5px 10px", color: C.text, cursor: "pointer", fontSize: 14 }}>
                🔔
                {unreadNotifCount > 0 && <span style={{ position: "absolute", top: -4, right: -4, background: C.red, color: "#fff", borderRadius: 10, fontSize: 9, fontWeight: 700, padding: "1px 5px", minWidth: 14, textAlign: "center" }}>{unreadNotifCount}</span>}
              </button>
              {showNotifications && (
                <div style={{ position: "absolute", top: "calc(100% + 6px)", right: 0, background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, width: 320, maxHeight: 400, overflowY: "auto", boxShadow: "0 8px 24px #00000044", zIndex: 2000 }}>
                  <div style={{ padding: "10px 14px", borderBottom: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: C.text, textTransform: "uppercase" }}>{t(lang,"notifications")}</div>
                    {unreadNotifCount > 0 && <button onClick={markAllNotificationsRead} style={{ background: "none", border: "none", color: C.accent, cursor: "pointer", fontSize: 11 }}>{t(lang,"markAllRead")}</button>}
                  </div>
                  {notifications.length === 0 ? (
                    <div style={{ padding: 20, textAlign: "center", color: C.muted, fontSize: 12 }}>{t(lang,"noNotifications")}</div>
                  ) : notifications.map(n => (
                    <div key={n.id} onClick={() => !n.read && markNotificationRead(n.id)} style={{ padding: "10px 14px", borderBottom: `1px solid ${C.border}22`, background: n.read?"transparent":C.accent+"11", cursor: n.read?"default":"pointer" }}>
                      <div style={{ fontSize: 12, color: C.text }}>{n.message}</div>
                      <div style={{ fontSize: 10, color: C.muted, marginTop: 3 }}>{fmtDateTime(n.created_at)}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <span style={{ background: roleColor+"22", color: roleColor, border: `1px solid ${roleColor}44`, borderRadius: 4, padding: "3px 8px", fontSize: 11, fontWeight: 700, textTransform: "uppercase" }}>{roleIcon} {roleLabel}</span>
            <div style={{ fontSize: 11, color: C.muted, maxWidth: 130, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{userRole.name || session.user.email}</div>
            <button onClick={signOut} style={{ background: "transparent", border: `1px solid ${C.border}`, borderRadius: 6, padding: "5px 10px", color: C.muted, cursor: "pointer", fontSize: 12 }}>{t(lang,"signOut")}</button>
          </div>
        </div>
        <div style={{ display: "flex", overflowX: "auto" }}>
          {tabs.map(tb => <button key={tb} onClick={() => setTab(tb)} style={{ background: "transparent", border: "none", padding: "10px 16px", fontSize: 13, fontWeight: 600, cursor: "pointer", whiteSpace: "nowrap", color: activeTab===tb?C.accent:C.muted, borderBottom: `2px solid ${activeTab===tb?C.accent:"transparent"}` }}>{tb}</button>)}
        </div>
      </div>
      <div style={{ padding: "20px 16px", maxWidth: 1280, margin: "0 auto" }}>
        <ErrBanner msg={globalError} onDismiss={() => setGlobalError(null)} />
        {activeTab===t(lang,"overview") && <Overview workOrders={workOrders} assets={assets} vendors={vendors} lang={lang} isSupervisor={isSupervisor} isEngineer={isEngineer} />}
        {activeTab===t(lang,"pendingApprovalsSection") && <PendingApprovals userRole={userRole} isAdmin={isAdmin} lang={lang} assets={assets} vendors={vendors} onJumpToBreakdowns={() => setTab(t(lang,"breakdownsAndIssues"))} />}
        {activeTab===t(lang,"mySubmissions") && <MySubmissions userRole={userRole} lang={lang} />}
        {activeTab===t(lang,"breakdownsAndIssues") && <Breakdowns userRole={userRole} assets={assets} setAssets={setAssets} vendors={vendors} workOrders={workOrders} setWorkOrders={setWorkOrders} technicians={technicians} lang={lang} setIssuesFromParent={setIssues} isMaintenance={isMaintenance} isSupervisor={isSupervisor} isEngineer={isEngineer} />}
        {activeTab===t(lang,"tickets") && <Tickets userRole={userRole} isAdmin={isAdmin} isSupervisor={isSupervisor} isMaintenance={isMaintenance} isEngineer={isEngineer} technicians={technicians} assets={assets} workOrders={workOrders} setWorkOrders={setWorkOrders} vendors={vendors} lang={lang} sites={siteNames} />}
        {activeTab===t(lang,"insurance") && isEngineer && <InsuranceManagement assets={assets} isAdmin={isAdmin} lang={lang} sites={siteNames} />}
        {activeTab===t(lang,"purchaseOrders") && isEngineer && <PurchaseOrders assets={assets} isAdmin={isAdmin} lang={lang} userRole={userRole} />}
        {activeTab===t(lang,"workOrders") && <WorkOrders workOrders={workOrders} setWorkOrders={setWorkOrders} loading={loading.workOrders} onAdd={r => setWorkOrders(p => [r,...p])} isAdmin={isAdmin} isSupervisor={isSupervisor} isMaintenance={isMaintenance} isEngineer={isEngineer} technicians={technicians} vendors={vendors} assets={assets} lang={lang} userRole={userRole} sites={siteNames} />}
        {activeTab===t(lang,"assets") && <Assets assets={assets} setAssets={setAssets} loading={loading.assets} onAdd={r => setAssets(p => [r,...p])} isAdmin={isAdmin} isSupervisor={isSupervisor} isMaintenance={isMaintenance} isEngineer={isEngineer} vendors={vendors} lang={lang} userRole={userRole} sites={siteNames} />}
        {activeTab===t(lang,"vendors") && <Vendors vendors={vendors} setVendors={setVendors} loading={loading.vendors} onAdd={r => setVendors(p => [r,...p])} isAdmin={isAdmin} lang={lang} />}
        {activeTab===t(lang,"pmPlanner") && <PMUpload assets={assets} workOrders={workOrders} onAssetsImported={r => setAssets(p => [...p,...r])} onWorkOrdersGenerated={r => setWorkOrders(p => [...r,...p])} lang={lang} sites={siteNames} />}
        {activeTab===t(lang,"reports") && <Reports workOrders={workOrders} assets={assets} vendors={vendors} lang={lang} issues={issues} isSupervisor={isSupervisor} sites={siteNames} />}
        {activeTab===t(lang,"calendar") && <MaintenanceCalendar workOrders={workOrders} assets={assets} lang={lang} />}
        {activeTab===t(lang,"partsCatalogMgmt") && isSupervisor && <PartsCatalogMgmt lang={lang} isAdmin={isAdmin} isSupervisor={isSupervisor} isEngineer={isEngineer} userRole={userRole} />}
        {activeTab===t(lang,"users") && isAdmin && <UserManagement lang={lang} sites={siteNames} userRole={userRole} />}
        {activeTab===t(lang,"sitesManagement") && isAdmin && <SitesManagement sites={sites} setSites={setSites} lang={lang} userRole={userRole} isAdmin={isAdmin} />}
        {activeTab===t(lang,"auditTrail") && isAdmin && <AuditTrail lang={lang} sites={siteNames} />}
      </div>
    </div>
  );
}



