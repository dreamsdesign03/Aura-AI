import { useState, useEffect, useMemo } from "react";
import { PhoneOutgoing, Plus, Loader2, RefreshCw, Play, Pause, XCircle, Search, Download, ChevronRight, AlertCircle, Clock, CheckCircle2, Building2, Trash2 } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import BulkCallModal from "@/components/BulkCallModal";
import EditCampaignModal from "@/components/EditCampaignModal";
import AllConversations from "@/components/AllConversations";
import { format } from "date-fns";
import * as XLSX from "xlsx-js-style";
import { cleanEnglishName } from "@/lib/utils";
import { getContactDisplayName, getContactInitials, hasValidName, formatPhoneForDisplay } from "@/lib/contactName";
import { useIsAdmin } from "@/contexts/AuthContext";

const STATUS_LABEL = {
  booked: "Appointment booked", not_booked: "Answered, not booked", no_answer: "Not picked up",
  calling: "Calling now", pending: "Pending", failed: "Failed", invalid: "Invalid",
  not_interested: "Not interested", do_not_call: "Do not call"
};
const statusLabel = (s) => STATUS_LABEL[s] || s;

export default function BulkCalling() {
  const isAdmin = useIsAdmin();
  const { toast } = useToast();
  const [campaigns, setCampaigns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showNew, setShowNew] = useState(false);
  const [selectedId, setSelectedId] = useState(null);
  const [view, setView] = useState('campaigns');
  const [deletingId, setDeletingId] = useState(null);

  const handleDeleteCampaign = async (e, c) => {
    e.stopPropagation();
    if (!confirm(`Delete campaign "${c.name}"? This will remove all its contacts and call logs.`)) return;
    setDeletingId(c.id);
    try {
      const res = await fetch(`/api/bulk-calling/${c.id}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Delete failed');
      setCampaigns((prev) => prev.filter((item) => item.id !== c.id));
      toast({ title: 'Campaign deleted', description: c.name });
    } catch (err) {
      toast({ title: 'Could not delete campaign', description: err.message, variant: 'destructive' });
    } finally {
      setDeletingId(null);
    }
  };

  const loadCampaigns = async () => {
    try {
      const res = await fetch("/api/bulk-calling");
      const data = await res.json();
      setCampaigns(Array.isArray(data) ? data : []);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadCampaigns();
    const id = setInterval(() => {
      if (!document.hidden) loadCampaigns();
    }, 30000);
    return () => clearInterval(id);
  }, []);

  if (selectedId) {
    return <BulkCallDetail id={selectedId} onBack={() => setSelectedId(null)} />;
  }

  return (
    <div className="flex flex-col h-full bg-[#FCF7F4]">
      <div className="flex-shrink-0 px-6 py-5 border-b border-[#CBD5E1] bg-white flex items-center justify-between">
        <div>
          <h1 className="text-xl font-extrabold text-[#0F172A] flex items-center gap-2">
            <PhoneOutgoing className="w-5 h-5 text-[#A4285E]" />
            Bulk AI Calling
          </h1>
          <p className="text-xs text-[#475569] font-medium mt-1">Manage and track AI voice campaigns</p>
          <div className="co-pill-tabs mt-3">
            <button
              type="button"
              onClick={() => setView('campaigns')}
              className={`co-pill-tab ${view === 'campaigns' ? 'active' : ''}`}
            >
              Campaigns
            </button>
            <button
              type="button"
              onClick={() => setView('conversations')}
              className={`co-pill-tab ${view === 'conversations' ? 'active' : ''}`}
            >
              All Conversations
            </button>
          </div>
        </div>
        {view === 'campaigns' && (
          <button
            type="button"
            onClick={() => setShowNew(true)}
            className="co-btn co-btn-primary"
          >
            <Plus className="w-4 h-4" />
            New Campaign
          </button>
        )}
      </div>

      <div className="flex-1 overflow-auto p-6">
        {view === 'conversations' ? (
          <AllConversations />
        ) : (
        <div className="aura-card overflow-hidden">
          {loading ? (
            <div className="p-12 flex justify-center text-gray-400">
              <Loader2 className="w-6 h-6 animate-spin" />
            </div>
          ) : campaigns.length === 0 ? (
            <div className="p-16 text-center">
              <PhoneOutgoing className="w-12 h-12 text-gray-200 mx-auto mb-4" />
              <h3 className="text-gray-900 font-bold mb-1">No campaigns yet</h3>
              <p className="text-xs text-gray-500 mb-4">Click New Campaign to upload a list.</p>
              <button onClick={() => setShowNew(true)} className="text-sm font-medium text-pink-600 hover:text-pink-700">
                Create Campaign →
              </button>
            </div>
          ) : (
            <table className="w-full text-left text-sm whitespace-nowrap">
              <thead className="bg-gray-50 border-b border-gray-100 text-xs text-gray-500 font-medium">
                <tr>
                  <th className="px-5 py-3">Campaign Name</th>
                  <th className="px-5 py-3">Branch</th>
                  <th className="px-5 py-3">Created</th>
                  <th className="px-5 py-3">Total Calls</th>
                  <th className="px-5 py-3">Booked</th>
                  <th className="px-5 py-3">Status</th>
                  <th className="px-5 py-3">Progress</th>
                  {isAdmin && <th className="px-5 py-3 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {campaigns.map(c => (
                  <tr key={c.id} onClick={() => setSelectedId(c.id)} className="hover:bg-gray-50 cursor-pointer transition-colors group">
                    <td className="px-5 py-3 font-bold text-gray-900 group-hover:text-pink-700">{c.name}</td>
                    <td className="px-5 py-3 text-gray-500 text-sm">{c.branch || 'Branch Not Available'}</td>
                    <td className="px-5 py-3 text-gray-500">
                      {format(new Date(c.created_at), "MMM d, yyyy h:mm a")}
                    </td>
                    <td className="px-5 py-3 font-semibold text-gray-700">{c.total}</td>
                    <td className="px-5 py-3 font-bold text-green-600">{c.booked_count || 0}</td>
                    <td className="px-5 py-3">
                      <span className={`px-2.5 py-1 rounded-md text-[11px] font-bold uppercase tracking-wider ${c.status === 'running' ? 'bg-green-100 text-green-700' :
                        c.status === 'paused_hours' ? 'bg-amber-100 text-amber-700' :
                          c.status === 'waiting' ? 'bg-blue-100 text-blue-700' :
                            c.status === 'completed' ? 'bg-gray-100 text-gray-600' :
                              c.status === 'error' ? 'bg-red-100 text-red-700' :
                                'bg-gray-100 text-gray-600'
                        }`}>
                        {c.enabled ? (c.status === 'draft' || c.status === 'stopped' ? 'starting' : c.status) : (c.status === 'running' ? 'stopped' : c.status)}
                      </span>
                    </td>
                    <td className="px-5 py-3">
                      <div className="flex items-center gap-3">
                        {c.enabled ? <div className="w-2 h-2 rounded-full bg-green-500 animate-pulse" /> : <div className="w-2 h-2 rounded-full bg-gray-300" />}
                        <div className="text-xs font-semibold text-gray-500">{c.enabled ? 'ON' : 'OFF'}</div>
                      </div>
                    </td>
                    {isAdmin && (
                      <td className="px-5 py-3 text-right" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          onClick={(e) => handleDeleteCampaign(e, c)}
                          disabled={deletingId === c.id}
                          title="Delete campaign"
                          className="p-1.5 rounded-lg text-gray-400 hover:text-red-600 hover:bg-red-50 transition-colors disabled:opacity-50"
                        >
                          {deletingId === c.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        )}
      </div>

      <BulkCallModal isOpen={showNew} onClose={() => setShowNew(false)} onComplete={loadCampaigns} />
    </div>
  );
}

function BulkCallDetail({ id, onBack }) {
  const isAdmin = useIsAdmin();
  const { toast } = useToast();
  const [campaign, setCampaign] = useState(null);
  const [stats, setStats] = useState({});
  const [contacts, setContacts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [filterStatus, setFilterStatus] = useState("all");

  const [drawerContact, setDrawerContact] = useState(null);
  const [attempts, setAttempts] = useState([]);

  const [showConfirm, setShowConfirm] = useState(false);

  const loadDetail = async () => {
    try {
      const [cRes, contRes] = await Promise.all([
        fetch(`/api/bulk-calling/${id}`),
        fetch(`/api/bulk-calling/${id}/contacts`)
      ]);
      if (cRes.ok) {
        const data = await cRes.json();
        setCampaign(data.campaign);
        setStats(data.stats || {});
      }
      if (contRes.ok) {
        setContacts(await contRes.json());
      }
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDetail();
    const i = setInterval(() => {
      if (!document.hidden) loadDetail();
    }, 15000);
    return () => clearInterval(i);
  }, [id]);

  // Pull results from Sarvam (works even if the webhook is delayed): once on open, then every 8s while ON.
  const [showEdit, setShowEdit] = useState(false);
  const syncFromSarvam = async () => {
    try {
      const r = await fetch(`/api/bulk-calling/${id}/sync`, { method: "POST" });
      const d = await r.json().catch(() => ({}));
      if (r.ok) loadDetail();
      return r.ok ? { ok: true, ...d } : { ok: false, error: d.error || ("HTTP " + r.status) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  };
  useEffect(() => {
    if (!campaign?.sarvam_campaign_id) return;
    syncFromSarvam();
    if (!campaign.enabled) return;
    const i = setInterval(() => {
      if (!document.hidden) syncFromSarvam();
    }, 20000);
    return () => clearInterval(i);
  }, [campaign?.sarvam_campaign_id, campaign?.enabled]);

  useEffect(() => {
    if (!drawerContact || !campaign?.id) { setAttempts([]); return; }
    let cancelled = false;
    // Clear immediately so the previous contact's attempts/conversation never flash
    // while this contact's history is loading.
    setAttempts([]);

    const fetchAttempts = async () => {
      try {
        const r = await fetch(`/api/bulk-calling/${campaign.id}/contacts/${drawerContact.id}/attempts`);
        if (r.ok) {
          const data = await r.json();
          if (!cancelled && Array.isArray(data)) {
            setAttempts(data);
          }
        }
      } catch (err) {
        console.error(err);
      }
    };

    fetchAttempts();
    const timer = setInterval(fetchAttempts, 3500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [drawerContact?.id, campaign?.id]);

  // Tick endpoint - fires every 8s while campaign is ON to dispatch next call
  useEffect(() => {
    let interval;
    // Campaigns launched on Sarvam are dialed by Sarvam, so no browser tick needed.
    if (campaign && campaign.enabled && campaign.status !== 'completed' && !campaign.sarvam_campaign_id) {
      interval = setInterval(async () => {
        try {
          const r = await fetch(`/api/bulk-calling/tick`, { method: "POST" });
          const data = await r.json();
          if (!r.ok) {
            console.error('[BulkCalling Tick] ❌ Error', r.status, data);
          } else {
            console.log('[BulkCalling Tick] ✅', data.status || 'ok', 'actions:', data.actions?.length || 0, data.actions || []);
          }
        } catch (e) {
          console.error('[BulkCalling Tick] ❌ fetch failed', e);
        }
      }, 8000);
    }
    return () => clearInterval(interval);
  }, [campaign?.enabled, campaign?.status, campaign?.sarvam_campaign_id]);


  const toggleCampaign = async (enabled) => {
    if (enabled) {
      setShowConfirm(true);
      return;
    }

    // Disable
    try {
      const res = await fetch(`/api/bulk-calling/${id}/toggle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false })
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Toggle failed");
      toast({ title: `Campaign Paused` });
      loadDetail();
    } catch (err) {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    }
  };

  const confirmStart = async () => {
    setShowConfirm(false);
    try {
      const res = await fetch(`/api/bulk-calling/${id}/toggle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true })
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Toggle failed");
      toast({ title: `Campaign Started!` });
      // Kick off first tick
      fetch(`/api/bulk-calling/tick`, { method: "POST" }).catch(() => null);
      loadDetail();
    } catch (err) {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    }
  };

  const exportCsv = () => {
    const ws = XLSX.utils.json_to_sheet(contacts.map(c => ({
      ID: c.id,
      Name: c.name,
      Company: c.company,
      Phone: c.phone10,
      Email: c.email,
      Status: c.status,
      Attempts: c.attempts,
      "Last Summary": c.last_summary,
      "Last Sentiment": c.last_sentiment,
      "Booked At": c.booked_datetime_text,
      "Recording": c.recording_url
    })));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Contacts");
    XLSX.writeFile(wb, `${campaign.name.replace(/\\s/g, '_')}_Results.xlsx`);
  };

  if (loading) return <div className="p-12 flex justify-center h-full items-center"><Loader2 className="w-8 h-8 animate-spin text-pink-600" /></div>;
  if (!campaign) return <div className="p-12 text-center text-red-500">Not found</div>;

  const total = campaign.total || contacts.length;
  const pending = stats.pending || 0;
  const called = (stats.booked || 0) + (stats.not_booked || 0) + (stats.no_answer || 0) + (stats.failed || 0) + (stats.not_interested || 0) + (stats.calling || 0);

  const progressPct = total > 0 ? Math.min(100, (called / total) * 100) : 0;

  const filteredContacts = contacts.filter(c => {
    if (filterStatus !== 'all' && c.status !== filterStatus) return false;
    if (search && !(c.name?.toLowerCase().includes(search.toLowerCase()) || cleanEnglishName(c.name).toLowerCase().includes(search.toLowerCase()) || c.phone10?.includes(search) || c.company?.toLowerCase().includes(search.toLowerCase()))) return false;
    return true;
  });

  return (
    <div className="flex flex-col h-full bg-[#FCF7F4] relative">
      <div className="flex-shrink-0 px-6 py-4 border-b border-gray-200 bg-white flex items-center justify-between">
        <div className="flex items-center gap-4">
          <button onClick={onBack} className="w-8 h-8 flex items-center justify-center rounded-full hover:bg-gray-100 text-gray-500">
            ←
          </button>
          <div>
            <h1 className="text-lg font-bold text-gray-900 flex items-center gap-2">
              {campaign.name}
              {campaign.enabled && <div className="w-2.5 h-2.5 rounded-full bg-green-500 animate-pulse ml-2" />}
            </h1>
            <p className="text-[11px] text-gray-500 flex items-center gap-2">
              {format(new Date(campaign.created_at), "PP p")}
              <span>•</span>
              <span className="font-semibold text-pink-700">{campaign.enabled ? 'AI CALLING ON' : 'AI CALLING OFF'}</span>
              {campaign.branch && <span>•</span>}
              {campaign.branch && <span className="font-medium text-gray-600 flex items-center gap-1"><Building2 className="w-3.5 h-3.5 text-pink-600" /> {campaign.branch}</span>}
            </p>
          </div>
        </div>
        <div className="flex gap-4 items-center">
          <div className="text-xs font-bold text-gray-500">
            {campaign.status === 'running' && campaign.enabled ? 'Calling in progress...' :
              campaign.status === 'paused_hours' ? 'Paused (Outside calling hours)' :
                campaign.status === 'completed' ? 'Campaign Completed!' :
                  campaign.status === 'waiting' ? 'Waiting for retry...' :
                    campaign.error_message ? <span className="text-red-500">Error: {campaign.error_message}</span> :
                      'Stopped'}
          </div>

          {campaign.status !== 'completed' && (
            <button onClick={() => setShowEdit(true)} className="px-4 py-2.5 rounded-xl font-bold border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 text-sm">
              Edit Schedule
            </button>
          )}
          <button
            onClick={() => toggleCampaign(!campaign.enabled)}
            disabled={campaign.status === 'completed'}
            className={`px-6 py-2.5 rounded-xl font-bold shadow-sm transition-all ${campaign.status === 'completed' ? 'bg-gray-200 text-gray-500 cursor-not-allowed' :
              campaign.enabled ? 'bg-amber-100 text-amber-800 hover:bg-amber-200' :
                'bg-pink-600 text-white hover:bg-pink-700'
              }`}
          >
            {campaign.enabled ? 'Pause Calling' : 'Start Calling'}
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-auto p-6 space-y-6">
        {showEdit && <EditCampaignModal campaign={campaign} onClose={() => setShowEdit(false)} onSaved={loadDetail} />}
        {/* Conf modal */}
        {showConfirm && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
            <div className="bg-white rounded-2xl p-6 max-w-sm w-full shadow-2xl">
              <h3 className="text-lg font-bold text-gray-900 mb-2">Start Campaign?</h3>
              <p className="text-sm text-gray-600 mb-6">
                {campaign.sarvam_settings ? (
                  <>
                    {pending} contacts will be called by {campaign.sarvam_settings?.agentType === 'misha' ? 'Misha (AI)' : 'Ria (AI)'} at {campaign.sarvam_settings.attemptsPerSecond} call(s)/sec.<br /><br />
                    Calling hours: {campaign.sarvam_settings.startTime} - {campaign.sarvam_settings.endTime} IST.<br />
                    {campaign.sarvam_settings.retry?.enabled ? `Retries: ${campaign.sarvam_settings.retry.maxRetries}` : 'No retries'}
                  </>
                ) : (
                  <>
                    {pending} contacts will be called one by one by Ria (AI).<br /><br />
                    Calling hours: 10:00 AM - 7:30 PM IST.
                  </>
                )}
              </p>
              <div className="flex gap-3">
                <button onClick={() => setShowConfirm(false)} className="flex-1 py-2 font-semibold text-gray-600 hover:bg-gray-100 rounded-lg">Cancel</button>
                <button onClick={confirmStart} className="flex-1 py-2 font-bold bg-pink-600 text-white hover:bg-pink-700 rounded-lg shadow-sm">Start Calling</button>
              </div>
            </div>
          </div>
        )}

        {/* Progress */}
        <div className="aura-card p-6">
          <div className="flex items-center justify-between mb-4">
            <h3 className="font-bold text-gray-800">Overall Progress</h3>
            <div className="text-sm font-semibold text-pink-600">{called} / {total} Called ({Math.round(progressPct)}%)</div>
          </div>
          <div className="w-full bg-pink-100 rounded-full h-3 overflow-hidden">
            <div className="bg-pink-600 h-full rounded-full transition-all duration-1000" style={{ width: `${progressPct}%` }} />
          </div>

          <div className="grid grid-cols-6 gap-4 mt-8">
            <div className="bg-blue-50 p-4 rounded-xl border border-blue-100">
              <div className="text-xs font-semibold text-blue-600 uppercase mb-1">Pending</div>
              <div className="text-2xl font-bold text-blue-900">{pending}</div>
            </div>
            <div className="bg-amber-50 p-4 rounded-xl border border-amber-100">
              <div className="text-xs font-semibold text-amber-600 uppercase mb-1">Calling Now</div>
              <div className="text-2xl font-bold text-amber-900">{stats.calling || 0}</div>
            </div>
            <div className="bg-green-50 p-4 rounded-xl border border-green-100">
              <div className="text-xs font-semibold text-green-600 uppercase mb-1">Booked!</div>
              <div className="text-2xl font-bold text-green-900">{stats.booked || 0}</div>
            </div>
            <div className="bg-gray-50 p-4 rounded-xl border border-gray-100">
              <div className="text-xs font-semibold text-gray-500 uppercase mb-1">Not Booked</div>
              <div className="text-2xl font-bold text-gray-800">{stats.not_booked || 0}</div>
            </div>
            <div className="bg-orange-50 p-4 rounded-xl border border-orange-100">
              <div className="text-xs font-semibold text-orange-600 uppercase mb-1">No Answer</div>
              <div className="text-2xl font-bold text-orange-900">{stats.no_answer || 0}</div>
            </div>
            <div className="bg-red-50 p-4 rounded-xl border border-red-100">
              <div className="text-xs font-semibold text-red-600 uppercase mb-1">Failed/Invalid</div>
              <div className="text-2xl font-bold text-red-900">{(stats.failed || 0) + (stats.invalid || 0)}</div>
            </div>
          </div>
        </div>

        {/* Contacts Table */}
        <div className="aura-card overflow-hidden flex flex-col h-[500px]">
          <div className="px-5 py-3 border-b border-[#CBD5E1] bg-[#FCFAFB] flex flex-wrap items-center justify-between gap-4">
            <div className="co-pill-tabs">
              {['all', 'pending', 'calling', 'booked', 'not_booked', 'no_answer', 'failed'].map(s => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setFilterStatus(s)}
                  className={`co-pill-tab ${filterStatus === s ? 'active' : ''}`}
                >
                  {s.replace('_', ' ')}
                </button>
              ))}
            </div>
            <div className="flex gap-2 items-center">
              <div className="relative">
                <Search className="w-4 h-4 text-[#475569] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text" placeholder="Search..." value={search} onChange={e => setSearch(e.target.value)}
                  className="h-[36px] pl-9 pr-4 bg-white border border-[#CBD5E1] rounded-lg text-[13px] font-medium text-[#0F172A] placeholder:text-[#64748B] hover:border-[#94A3B8] focus:border-[#CB3273] focus:ring-2 focus:ring-[#CB3273]/20 outline-none w-64 shadow-xs"
                />
              </div>
              {campaign.sarvam_campaign_id && (
                <button
                  type="button"
                  onClick={async () => { const r = await syncFromSarvam(); toast({ title: r.ok ? `Synced from Sarvam (${r.found ?? 0} calls found, ${r.created ?? 0} updated)` : "Sync failed", description: r.ok ? undefined : r.error, variant: r.ok ? undefined : "destructive" }); }}
                  className="co-btn"
                  title="Sync results from Sarvam"
                >
                  <RefreshCw className="w-4 h-4" />
                </button>
              )}
              <button
                type="button"
                onClick={exportCsv}
                className="co-btn"
                title="Export CSV"
              >
                <Download className="w-4 h-4" /> Export
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-auto">
            <table className="w-full text-left text-sm whitespace-nowrap">
              <thead className="bg-white text-xs uppercase tracking-wider text-gray-500 font-semibold border-b border-gray-100 sticky top-0 z-10 shadow-sm">
                <tr>
                  <th className="px-5 py-3">Contact</th>
                  <th className="px-5 py-3">Phone</th>
                  <th className="px-5 py-3">Email</th>
                  <th className="px-5 py-3">Status</th>
                  <th className="px-5 py-3">Attempts</th>
                  <th className="px-5 py-3">Last Result</th>
                  <th className="px-5 py-3"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50 text-xs">
                {filteredContacts.map((c, i) => (
                  <tr key={i} onClick={() => setDrawerContact(c)} className="hover:bg-blue-50/50 cursor-pointer transition-colors">
                    <td className="px-5 py-3">
                      <div className="font-bold text-gray-900">{getContactDisplayName(c)}</div>
                      {c.company && <div className="text-gray-500 text-[10px]">{c.company}</div>}
                    </td>
                    <td className="px-5 py-3 font-medium text-gray-600">{c.phone10}</td>
                    <td className="px-5 py-3 text-gray-500 text-[11px]">{c.email ? c.email : 'Email Not Available'}</td>
                    <td className="px-5 py-3">
                      <span className={`px-2.5 py-1 rounded-md text-[10px] font-bold uppercase tracking-wider ${c.status === 'booked' ? 'bg-green-100 text-green-700' :
                        c.status === 'calling' ? 'bg-amber-100 text-amber-700 animate-pulse' :
                          c.status === 'no_answer' ? 'bg-orange-100 text-orange-700' :
                            c.status === 'failed' || c.status === 'invalid' ? 'bg-red-100 text-red-700' :
                              c.status === 'not_booked' ? 'bg-gray-200 text-gray-700' :
                                'bg-blue-100 text-blue-700'
                        }`}>
                        {c.status}
                      </span>
                      {c.status === 'no_answer' && c.next_attempt_at && (
                        <div className="text-[10px] text-gray-400 mt-1 flex items-center gap-1">
                          <Clock className="w-3 h-3" /> Retry at {format(new Date(c.next_attempt_at), "HH:mm")}
                        </div>
                      )}
                    </td>
                    <td className="px-5 py-3 text-gray-500 font-semibold text-center">{c.attempts} / {campaign.max_attempts}</td>
                    <td className="px-5 py-3">
                      <div className="max-w-[200px] truncate text-gray-600" title={c.last_summary}>{c.last_summary || '-'}</div>
                      {c.status === 'booked' && c.booked_datetime_text && c.booked_datetime_text !== 'none' && <div className="text-green-600 font-bold mt-1 text-[10px]">Booked: {c.booked_datetime_text}</div>}
                    </td>
                    <td className="px-5 py-3 text-right text-gray-400">
                      <ChevronRight className="w-4 h-4 ml-auto" />
                    </td>
                  </tr>
                ))}
                {filteredContacts.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-5 py-12 text-center text-gray-400 font-medium">No contacts match your filters.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* DRAWER */}
      {drawerContact && (
        <div className="absolute top-0 right-0 bottom-0 w-96 bg-white shadow-2xl border-l border-gray-200 z-40 flex flex-col animate-in slide-in-from-right duration-200">
          <div className="p-5 border-b border-gray-100 flex items-center justify-between bg-gray-50">
            <div>
              <h3 className="font-bold text-gray-900">{getContactDisplayName(drawerContact)}</h3>
              <p className="text-xs text-gray-500">{drawerContact.phone10}</p>
              <p className="text-xs text-gray-500 mt-1">{drawerContact.email ? drawerContact.email : 'Email Not Available'}</p>
              <span className={`inline-block mt-1 px-2 py-0.5 rounded text-[10px] font-bold uppercase ${drawerContact.status === 'booked' ? 'bg-green-100 text-green-700' : drawerContact.status === 'no_answer' ? 'bg-orange-100 text-orange-700' : 'bg-gray-200 text-gray-700'}`}>{statusLabel(drawerContact.status)}</span>
              {drawerContact.status === 'booked' && drawerContact.booked_datetime_text && drawerContact.booked_datetime_text !== 'none' && <div className="text-[11px] text-green-700 font-bold mt-1">Appointment: {drawerContact.booked_datetime_text}</div>}
            </div>
            <button onClick={() => setDrawerContact(null)} className="p-1.5 hover:bg-gray-200 rounded-lg text-gray-500"><XCircle className="w-5 h-5" /></button>
          </div>

          <div className="flex-1 overflow-auto p-5 space-y-6 bg-gray-50/30">
            <h4 className="text-xs font-bold text-gray-400 uppercase tracking-wider">Attempt History</h4>
            {attempts.length === 0 ? (
              <div className="text-sm text-gray-400 text-center py-8">No calls placed yet.</div>
            ) : (
              <div className="space-y-4">
                {attempts.map(a => {
                  const transcript = a.transcript || [];
                  return (
                    <div key={a.id} className="bg-white border border-gray-200 rounded-xl p-4 shadow-sm relative">
                      <div className="absolute -left-2 -top-2 w-5 h-5 bg-pink-100 text-pink-700 rounded-full flex items-center justify-center text-[10px] font-bold">
                        {a.attempt_no}
                      </div>
                      <div className="flex justify-between items-start mb-2">
                        <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${a.call_status === 'completed' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>
                          {a.call_status}
                        </span>
                        <span className="text-[10px] text-gray-400">{format(new Date(a.started_at), "MMM d, HH:mm")}</span>
                      </div>
                      <div className="text-xs font-bold text-gray-800 mb-1">Outcome: <span className="text-pink-600">{a.outcome}</span></div>

                      {!a.interaction_id && (a.outcome === 'no_answer' || a.call_status === 'no_answer' || a.call_status === 'busy' || a.call_status === 'failed') && (
                        <div className="text-[11px] text-orange-600 mb-2">Call was not picked up - no conversation.</div>
                      )}

                      {/* AI Conversation Transcript */}
                      {isAdmin && (
                        <>
                          <CallConversation
                            key={a.interaction_id || a.id}
                            interactionId={a.interaction_id}
                            fallbackTranscript={a.transcript}
                            recordingUrl={a.recording_url}
                          />

                          <div className="text-[11px] text-gray-600 italic border-l-2 border-gray-200 pl-2 my-2">{a.summary || 'No summary provided.'}</div>
                        </>
                      )}
                      {isAdmin && (a.recording_url || a.transcript?.length) && (
                        <div className="mt-3 flex items-center gap-3 flex-wrap">
                          {a.recording_url && (
                            <a href={a.recording_url} target="_blank" rel="noreferrer" className="text-[11px] font-bold text-pink-600 flex items-center gap-1 hover:underline">
                              <Play className="w-3 h-3" /> Recording
                            </a>
                          )}
                          {a.transcript?.length && (
                            <span className="text-[11px] font-medium text-green-600 flex items-center gap-1">
                              <CheckCircle2 className="w-3 h-3" /> Transcript available
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

    </div>
  );
}

// Full conversation (original language) + audio, loaded on demand from Sarvam with database fallback.
function CallConversation({ interactionId, fallbackTranscript, recordingUrl }) {
  const [msgs, setMsgs] = useState(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);
  const iid = interactionId ? encodeURIComponent(interactionId) : "";

  // Parse fallback if available
  const parsedFallback = useMemo(() => {
    if (!fallbackTranscript) return null;
    let t = fallbackTranscript;
    if (typeof t === 'string') {
      try { t = JSON.parse(t); } catch { return null; }
    }
    return Array.isArray(t) && t.length > 0 ? t : null;
  }, [fallbackTranscript]);

  useEffect(() => {
    setMsgs(null);
    setErr("");
    if (interactionId) {
      load();
    } else if (parsedFallback) {
      setMsgs(parsedFallback);
    }
  }, [interactionId, parsedFallback]);

  const load = async () => {
    setLoading(true);
    setErr("");
    try {
      const r = await fetch(`/api/bulk-calling/calls/transcript?iid=${iid}`);
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (parsedFallback) {
          setMsgs(parsedFallback);
          return;
        }
        throw new Error(d.error || "Could not load conversation");
      }
      const turns = d.messages || [];
      if (turns.length === 0 && parsedFallback) {
        setMsgs(parsedFallback);
      } else {
        setMsgs(turns);
      }
    } catch (e) {
      if (parsedFallback) {
        setMsgs(parsedFallback);
      } else {
        setErr(e.message);
      }
    } finally {
      setLoading(false);
    }
  };

  const effectiveMsgs = msgs || parsedFallback;
  const audioSrc = interactionId ? `/api/bulk-calling/calls/recording?iid=${iid}` : recordingUrl;

  if (!interactionId && !parsedFallback && !recordingUrl) return null;

  return (
    <div className="mb-3">
      <div className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-2">AI Conversation</div>
      {effectiveMsgs === null ? (
        loading
          ? <div className="text-[11px] text-gray-400 flex items-center gap-1"><Loader2 className="w-3 h-3 animate-spin" /> Loading conversation...</div>
          : <button onClick={load} className="text-[11px] font-bold text-pink-600 hover:underline flex items-center gap-1"><ChevronRight className="w-3 h-3" /> Retry loading conversation</button>
      ) : (
        <>
          {effectiveMsgs.length === 0 && <div className="text-[11px] text-gray-400">No transcript available for this attempt.</div>}
          <div className="space-y-2 max-h-96 overflow-y-auto">
            {effectiveMsgs.map((m, idx) => {
              const text = m.en_text || m.content || m.text || (typeof m === 'string' ? m : '');
              const indic = (m.indic_text && m.indic_text.trim() !== text) ? m.indic_text.trim() : '';
              const isUser = m.role === 'user' || m.speaker === 'user';
              return (
                <div key={idx} className={`text-[11px] leading-relaxed p-2.5 rounded-lg ${isUser ? 'bg-blue-50 text-blue-900 text-right' : 'bg-pink-50 text-pink-900'}`}>
                  <div className="font-semibold text-[10px] text-gray-500 mb-0.5">{isUser ? 'User / Patient' : 'Ria (AI Coordinator)'}:</div>
                  <div className="whitespace-pre-wrap">{text}</div>
                  {indic && (
                    <div className="text-[10px] text-gray-500 mt-1 pt-1 border-t border-black/5 italic">{indic}</div>
                  )}
                </div>
              );
            })}
          </div>
          {audioSrc && (
            <div className="mt-2.5">
              <audio controls preload="none" src={audioSrc} className="w-full" />
            </div>
          )}
        </>
      )}
      {err && !effectiveMsgs && <div className="text-[11px] text-red-500 mt-1">{err}</div>}
    </div>
  );
}