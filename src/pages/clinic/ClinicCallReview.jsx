import { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useRoute } from 'wouter';
import {
  ChevronLeft, Volume2, Play, Pause, Download, Clock, ArrowUpRight,
  RefreshCw, CalendarDays, PhoneCall, Phone, PhoneIncoming, PhoneOutgoing,
  Sparkles, Filter, Search, X, CheckCircle2, User, FileText, CheckCheck, MessageSquare
} from 'lucide-react';
import { clinicApi, dateLabel, timeLabel, datetimeLabel, fullName, cleanEnglishName } from '@/clinic/api';
import { getContactDisplayName } from '@/lib/contactName';
import { PageHead, Card, CardHead, Avatar, StatusChip, EmptyState, Spinner } from '@/clinic/ui';
import { useIsAdmin } from '@/contexts/AuthContext';
import { useBranch } from '@/contexts/BranchContext';

function formatDuration(sec) {
  if (!sec && sec !== 0) return '—';
  const s = Math.round(Number(sec) || 0);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function AudioPlayer({ src }) {
  const audioRef = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);
  const [audioError, setAudioError] = useState('');

  useEffect(() => {
    setPlaying(false);
    setCurrent(0);
    setDuration(0);
    setAudioError('');
    const a = audioRef.current;
    if (!a) return;
    const onTime = () => setCurrent(a.currentTime);
    const onLoaded = () => {
      if (Number.isFinite(a.duration) && a.duration > 0) setDuration(a.duration);
    };
    const onEnded = () => setPlaying(false);
    const onPause = () => setPlaying(false);
    const onPlay = () => { setPlaying(true); setAudioError(''); };
    const onError = () => {
      setPlaying(false);
      setAudioError('Unable to load audio stream. Try downloading MP3/WAV.');
    };
    a.addEventListener('timeupdate', onTime);
    a.addEventListener('loadedmetadata', onLoaded);
    a.addEventListener('durationchange', onLoaded);
    a.addEventListener('ended', onEnded);
    a.addEventListener('pause', onPause);
    a.addEventListener('play', onPlay);
    a.addEventListener('error', onError);
    return () => {
      a.removeEventListener('timeupdate', onTime);
      a.removeEventListener('loadedmetadata', onLoaded);
      a.removeEventListener('durationchange', onLoaded);
      a.removeEventListener('ended', onEnded);
      a.removeEventListener('pause', onPause);
      a.removeEventListener('play', onPlay);
      a.removeEventListener('error', onError);
    };
  }, [src]);

  const toggle = () => {
    if (!audioRef.current) return;
    if (playing) {
      audioRef.current.pause();
      setPlaying(false);
    } else {
      setAudioError('');
      audioRef.current.play()
        .then(() => setPlaying(true))
        .catch(() => {
          setPlaying(false);
          setAudioError('Playback failed. Try downloading MP3/WAV.');
        });
    }
  };

  const seek = (e) => {
    if (!audioRef.current || !duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const newTime = pos * duration;
    audioRef.current.currentTime = newTime;
    setCurrent(newTime);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
      {src && <audio ref={audioRef} src={src} preload="metadata" />}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <button
          type="button"
          className="co-btn co-btn-sm co-icon-btn"
          style={{
            background: playing ? '#A4285E' : '#FBE9F1',
            color: playing ? '#fff' : '#A4285E',
            width: 36,
            height: 36,
            borderRadius: 999,
          }}
          onClick={toggle}
          disabled={!src}
          aria-label={playing ? 'Pause' : 'Play'}
        >
          {playing ? <Pause size={15} /> : <Play size={15} />}
        </button>

        <div style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 10 }}>
          <div
            className="co-bar-track"
            onClick={seek}
            style={{ flex: 1, height: 6, cursor: src ? 'pointer' : 'default', borderRadius: 999 }}
          >
            <div
              className="co-bar-fill"
              style={{
                width: duration > 0 ? `${(current / duration) * 100}%` : '0%',
                background: '#A4285E',
                borderRadius: 999,
              }}
            />
          </div>
          <span className="co-xs co-mut" style={{ minWidth: 75, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
            {formatDuration(current)} / {formatDuration(duration || 0)}
          </span>
        </div>

        {src ? (
          <a
            href={src}
            download
            className="co-btn co-btn-sm"
            target="_blank"
            rel="noopener noreferrer"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11 }}
          >
            <Download size={12} /> Audio MP3/WAV
          </a>
        ) : (
          <span className="co-xs co-mut">Audio recording unavailable</span>
        )}
      </div>
      {audioError && (
        <div style={{ fontSize: 11.5, color: '#DC2626', marginTop: 2 }}>{audioError}</div>
      )}
    </div>
  );
}

function ProviderBadge({ provider }) {
  const p = (provider || 'plivo').toLowerCase();
  if (p === 'sarvam') {
    return (
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          padding: '2px 8px',
          borderRadius: 999,
          fontSize: 10.5,
          fontWeight: 700,
          background: '#EEF2FF',
          color: '#4F46E5',
          border: '1px solid #C7D2FE',
        }}
      >
        <Sparkles size={11} /> Sarvam AI
      </span>
    );
  }
  if (p === 'mock') {
    return (
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          padding: '2px 8px',
          borderRadius: 999,
          fontSize: 10.5,
          fontWeight: 700,
          background: '#F1F5F9',
          color: '#475569',
          border: '1px solid #E2E8F0',
        }}
      >
        Simulation
      </span>
    );
  }
  if (p === 'twilio') {
    return (
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          padding: '2px 8px',
          borderRadius: 999,
          fontSize: 10.5,
          fontWeight: 600,
          background: '#F8FAFC',
          color: '#64748B',
          border: '1px solid #E2E8F0',
        }}
      >
        Twilio (Legacy)
      </span>
    );
  }
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '2px 8px',
        borderRadius: 999,
        fontSize: 10.5,
        fontWeight: 700,
        background: '#E0F2FE',
        color: '#0284C7',
        border: '1px solid #BAE6FD',
      }}
    >
      <PhoneCall size={11} /> Plivo Telephony
    </span>
  );
}

function DirectionBadge({ direction }) {
  const d = (direction || 'outbound').toLowerCase();
  const isInbound = d === 'inbound';
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '2px 8px',
        borderRadius: 999,
        fontSize: 10.5,
        fontWeight: 700,
        background: isInbound ? '#ECFDF5' : '#F0F9FF',
        color: isInbound ? '#059669' : '#0284C7',
        border: isInbound ? '1px solid #A7F3D0' : '1px solid #BAE6FD',
      }}
    >
      {isInbound ? <PhoneIncoming size={11} /> : <PhoneOutgoing size={11} />}
      {isInbound ? 'Inbound' : 'Outbound'}
    </span>
  );
}

function SentimentBadge({ sentiment }) {
  if (!sentiment) return null;
  const s = sentiment.toLowerCase();
  const isPos = s.includes('positive') || s.includes('booked');
  const isNeg = s.includes('negative') || s.includes('not_interested');
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        padding: '1px 6px',
        borderRadius: 4,
        fontSize: 10,
        fontWeight: 600,
        background: isPos ? '#ECFDF5' : isNeg ? '#FEF2F2' : '#F8FAFC',
        color: isPos ? '#059669' : isNeg ? '#DC2626' : '#64748B',
      }}
    >
      {sentiment}
    </span>
  );
}

function normalizeTranscriptTurns(rawTranscript) {
  if (!rawTranscript) return [];
  let parsed = rawTranscript;
  if (typeof rawTranscript === 'string') {
    try {
      parsed = JSON.parse(rawTranscript);
    } catch {
      return [{ id: 0, speaker: 'AI Coordinator', text: rawTranscript }];
    }
  }

  if (Array.isArray(parsed)) {
    return parsed.map((t, idx) => {
      // Sarvam format: { role: 'agent'|'user', en_text: '...', indic_text: '...' }
      // Plivo / standard format: { speaker, speaker_role, text, message, content, role }
      const rawSpeaker = (t.speaker || '').trim();
      const isAgent =
        t.speaker_role === 'agent' ||
        t.role === 'agent' ||
        t.role === 'assistant' ||
        (rawSpeaker && /ai|agent|coordinator|aura/i.test(rawSpeaker));
      const enText = (t.en_text || t.text || t.message || t.content || t.original_message || '').trim();
      const indicText = (t.indic_text && t.indic_text.trim() !== enText) ? t.indic_text.trim() : '';
      const displayText = enText || indicText || (typeof t === 'string' ? t.trim() : '');
      const timeStr = t.time || t.timestamp || (t.time_in_call_secs != null ? `${t.time_in_call_secs}s` : null);

      return {
        id: idx,
        isAgent,
        rawSpeaker,
        speaker: rawSpeaker || (isAgent ? 'Aura AI / Coordinator' : 'Patient'),
        text: displayText,
        indicText: indicText,
        time: timeStr,
      };
    }).filter(turn => turn.text && turn.text.trim());
  }

  return [];
}

export default function ClinicCallReview({ id }) {
  const isAdmin = useIsAdmin();
  const { selectedBranch } = useBranch();
  const [, params] = useRoute('/clinic/call-review/:id');
  const activeId = id || params?.id;

  const [activeFilter, setActiveFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [isTranscribing, setIsTranscribing] = useState(false);

  // Helper: determine if a call counts as "booked"
  const isBookedCall = useCallback((call) => {
    const outcome = (call.outcome || '').toLowerCase().trim();
    const bookingType = (call.booking_type || '').toLowerCase().trim();
    
    // Check outcome values
    if (outcome === 'booked' || outcome === 'appointment_booked' || outcome === 'confirmed') {
      return true;
    }
    
    // Check booking_type for appointment-related types
    if (bookingType === 'appointment' || bookingType === 'consultation' || bookingType === 'booked') {
      return true;
    }
    
    return false;
  }, []);

  const directionFilter = (activeFilter === 'inbound' || activeFilter === 'outbound') ? activeFilter : undefined;

  const listQuery = useQuery({
    queryKey: ['clinic', 'call-reviews', selectedBranch, directionFilter],
    queryFn: () => clinicApi.callReviews({
      branch: selectedBranch || undefined,
      direction: directionFilter,
    }),
    enabled: !activeId,
    refetchInterval: 30_000,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
  });

  const detailQuery = useQuery({
    queryKey: ['clinic', 'call-review', activeId],
    queryFn: () => clinicApi.callReview(activeId),
    enabled: !!activeId,
    refetchInterval: (query) => {
      const call = query?.state?.data?.call;
      // If transcript/recording isn't loaded yet or call was recent, poll every 4s, else 12s
      if (!call || (!call.transcript && !call.recording_url)) return 4_000;
      return 12_000;
    },
    staleTime: 2_000,
    refetchOnWindowFocus: true,
  });

  const handleTranscribe = async () => {
    if (!activeId) return;
    setIsTranscribing(true);
    try {
      await clinicApi.transcribeCall(activeId);
      detailQuery.refetch();
    } catch (err) {
      alert(err.message || 'Transcription failed');
    } finally {
      setIsTranscribing(false);
    }
  };

  if (!activeId) {
    const rawCalls = listQuery.data?.calls || [];
    const serverStats = listQuery.data?.stats || {};
    const isAgentCall = (c) => {
      const p = (c?.provider || '').toLowerCase();
      if (p === 'sarvam' || p === 'elevenlabs') return true;
      const agent = (c?.agent_name || '').trim();
      return /\bAI\)/i.test(agent) || /^(ria|misha|ketki)\b/i.test(agent);
    };
    const stats = {
      total: serverStats.total ?? rawCalls.length,
      inbound: serverStats.inbound ?? rawCalls.filter(c => (c.direction || 'outbound').toLowerCase() === 'inbound').length,
      outbound: serverStats.outbound ?? rawCalls.filter(c => (c.direction || 'outbound').toLowerCase() === 'outbound').length,
      dialer: rawCalls.filter(c => !isAgentCall(c)).length,
      agent: rawCalls.filter(isAgentCall).length,
      recordings: serverStats.recordings ?? rawCalls.filter(c => !!c.recording_url).length,
      booked: serverStats.booked ?? rawCalls.filter(isBookedCall).length,
      total_duration: serverStats.total_duration ?? rawCalls.reduce((s, c) => s + (c.duration_secs || 0), 0),
    };

    const filteredCalls = rawCalls.filter(c => {
      const d = (c.direction || 'outbound').toLowerCase();

      if (activeFilter === 'inbound' && d !== 'inbound') return false;
      if (activeFilter === 'outbound' && d !== 'outbound') return false;
      if (activeFilter === 'dialer' && isAgentCall(c)) return false;
      if (activeFilter === 'agent' && !isAgentCall(c)) return false;
      if (activeFilter === 'recording' && !c.recording_url) return false;
      if (activeFilter === 'booked' && !isBookedCall(c)) return false;

      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const cleanQDigits = q.replace(/\D/g, '');

        const rawName = (c.display_name || c.lead_name || fullName(c) || '').toLowerCase();
        const cleanName = getContactDisplayName(c).toLowerCase();
        const company = (c.company_name || c.lead_company || c.company || '').toLowerCase();
        const toPhone = (c.to_phone || c.phone || '').toLowerCase();
        const cleanTo = toPhone.replace(/\D/g, '');
        const fromPhone = (c.from_phone || '').toLowerCase();
        const cleanFrom = fromPhone.replace(/\D/g, '');
        const sid = (c.call_sid || c.conversation_id || c.interaction_id || '').toLowerCase();
        const summary = (c.transcript_summary || '').toLowerCase();
        const provider = (c.provider || '').toLowerCase();
        const direction = (c.direction || '').toLowerCase();
        const status = (c.status || '').toLowerCase();
        const outcome = (c.outcome || '').toLowerCase();
        const sentiment = (c.sentiment || '').toLowerCase();
        const durationStr = formatDuration(c.duration_secs).toLowerCase();
        const dateStr = c.started_at ? `${dateLabel(c.started_at)} ${timeLabel(c.started_at)}`.toLowerCase() : '';
        const transcriptRaw = typeof c.transcript === 'string' ? c.transcript.toLowerCase() : JSON.stringify(c.transcript || '').toLowerCase();

        const matchText = (
          rawName.includes(q) ||
          cleanName.includes(q) ||
          company.includes(q) ||
          toPhone.includes(q) ||
          fromPhone.includes(q) ||
          sid.includes(q) ||
          summary.includes(q) ||
          provider.includes(q) ||
          direction.includes(q) ||
          status.includes(q) ||
          outcome.includes(q) ||
          sentiment.includes(q) ||
          durationStr.includes(q) ||
          dateStr.includes(q) ||
          transcriptRaw.includes(q) ||
          (cleanQDigits.length >= 3 && (cleanTo.includes(cleanQDigits) || cleanFrom.includes(cleanQDigits)))
        );

        if (!matchText) return false;
      }

      return true;
    });

    return (
      <div className="clinic-os">
        <PageHead
          title="Call Review & Telephony Transactions"
          subtitle="Real-time transaction logs across Plivo and Sarvam AI — inbound & outbound calls, recordings, and conversation transcripts."
        >
          <button
            type="button"
            className="co-btn co-btn-sm"
            onClick={async () => {
              await clinicApi.aiCallsSync();
              listQuery.refetch();
            }}
            disabled={listQuery.isFetching}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <RefreshCw size={13} className={listQuery.isFetching ? 'animate-spin' : ''} /> Refresh & Sync
          </button>
          <Link href="/clinic/dialer" className="co-btn co-btn-primary co-btn-sm">
            <PhoneCall size={14} /> Open Dialer
          </Link>
        </PageHead>

        {/* 6 Top KPI Metrics */}
        <div className="co-kpis co-rise-1" style={{ gridTemplateColumns: 'repeat(6, minmax(0, 1fr))' }}>
          <Card>
            <div className="co-kpi-label"><PhoneCall size={13} /> Total Calls</div>
            <div className="co-kpi-value">{stats.total}</div>
            <div className="co-kpi-foot">Telephony logged</div>
          </Card>
          <Card>
            <div className="co-kpi-label"><PhoneIncoming size={13} style={{ color: '#059669' }} /> Inbound Calls</div>
            <div className="co-kpi-value">{stats.inbound}</div>
            <div className="co-kpi-foot">Incoming to Clinic</div>
          </Card>
          <Card>
            <div className="co-kpi-label"><PhoneOutgoing size={13} style={{ color: '#0284C7' }} /> Outbound Calls</div>
            <div className="co-kpi-value">{stats.outbound}</div>
            <div className="co-kpi-foot">Dispatched</div>
          </Card>
          <Card>
            <div className="co-kpi-label"><PhoneCall size={13} style={{ color: '#0284C7' }} /> Dialer Calls</div>
            <div className="co-kpi-value">{stats.dialer}</div>
            <div className="co-kpi-foot">Human dialer calls</div>
          </Card>
          <Card>
            <div className="co-kpi-label"><Sparkles size={13} style={{ color: '#6366F1' }} /> Agent Calls</div>
            <div className="co-kpi-value">{stats.agent}</div>
            <div className="co-kpi-foot">AI voice agent calls</div>
          </Card>
          <Card>
            <div className="co-kpi-label"><Clock size={13} style={{ color: '#A4285E' }} /> Total Talk Time</div>
            <div className="co-kpi-value">{formatDuration(stats.total_duration)}</div>
            <div className="co-kpi-foot">Connected duration</div>
          </Card>
        </div>

        <Card flush rise="co-rise-2">
          {/* Filter Bar & Search */}
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              padding: '14px 18px',
              borderBottom: '1px solid #F3D9E5',
              background: '#FFFFFF',
            }}
          >
            {/* Consistent Aura Pill Tabs for Telephony Filter */}
            <div className="co-pill-tabs">
              {[
                { id: 'all', label: 'All Transactions', count: stats.total },
                { id: 'inbound', label: 'Inbound', count: stats.inbound },
                { id: 'outbound', label: 'Outbound', count: stats.outbound },
                { id: 'dialer', label: 'Dialer Call', count: stats.dialer },
                { id: 'agent', label: 'Agent Call', count: stats.agent },
                { id: 'booked', label: 'Booked', count: stats.booked },
                { id: 'recording', label: 'Recordings', count: stats.recordings },
              ].map(f => {
                const active = activeFilter === f.id;
                return (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setActiveFilter(f.id)}
                    className={`co-pill-tab ${active ? 'active' : ''}`}
                  >
                    <span>{f.label}</span>
                    <span className="co-pill-badge">{f.count ?? 0}</span>
                  </button>
                );
              })}
            </div>

            <div style={{ position: 'relative', width: 280, maxWidth: '100%' }}>
              <Search
                size={14}
                style={{
                  position: 'absolute',
                  left: 12,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: '#CB3273',
                  pointerEvents: 'none',
                }}
              />
              <input
                type="text"
                className="co-input"
                placeholder="Search by name, phone, Call SID..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                style={{
                  paddingLeft: 34,
                  paddingRight: searchQuery ? 28 : 12,
                  fontSize: 12.5,
                  height: 38,
                  borderRadius: 10,
                  border: '1px solid #F3D9E5',
                  outline: 'none',
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  style={{
                    position: 'absolute',
                    right: 8,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    background: 'none',
                    border: 'none',
                    color: '#94A3B8',
                    cursor: 'pointer',
                    padding: 2,
                  }}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          </div>

          {listQuery.isLoading ? (
            <div style={{ padding: '40px 20px' }}>
              <Spinner label="Loading telephony call transactions…" />
            </div>
          ) : filteredCalls.length === 0 ? (
            <EmptyState title="No calls matched filter">
              <p className="co-sm co-mut" style={{ marginTop: 6 }}>
                {searchQuery
                  ? `No calls matched "${searchQuery}". Try a different keyword.`
                  : activeFilter === 'booked'
                  ? 'No booked calls yet.'
                  : 'Outbound & inbound voice calls across Plivo and Sarvam AI will show up here.'}
              </p>
              <Link href="/clinic/dialer" className="co-btn co-btn-primary" style={{ marginTop: 14 }}>
                <PhoneCall size={13} /> Go to Dialer
              </Link>
            </EmptyState>
          ) : (
            <div className="co-table-wrap" style={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch', width: '100%', paddingBottom: 6 }}>
              <table className="co-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th style={{ width: 140, minWidth: 130, paddingLeft: 18 }}>Provider & Direction</th>
                    <th style={{ width: 200, minWidth: 180 }}>Patient / Caller</th>
                    <th style={{ width: 170, minWidth: 155 }}>Telephony Route</th>
                    <th style={{ width: 150, minWidth: 140 }}>Started At</th>
                    <th style={{ width: 75, minWidth: 70 }}>Duration</th>
                    <th style={{ minWidth: 200 }}>Status & Outcome</th>
                    <th style={{ width: 100, minWidth: 95, textAlign: 'right', paddingRight: 20 }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredCalls.map((c) => {
                    const patientName = getContactDisplayName(c);

                    return (
                      <tr key={c.id}>
                        <td style={{ paddingLeft: 18 }}>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
                            <ProviderBadge provider={c.provider} />
                            <DirectionBadge direction={c.direction} />
                          </div>
                        </td>
                        <td>
                          <div className="co-row" style={{ gap: 10, alignItems: 'center' }}>
                            <Avatar name={patientName} first={c.first_name} last={c.last_name} />
                            <div style={{ minWidth: 0 }}>
                              <div className="co-strong" title={patientName} style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 160 }}>
                                {patientName}
                              </div>
                              <div className="co-xs co-mut" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 160 }}>
                                {c.display_company || c.company || 'Aura Clinic'}
                              </div>
                              <div style={{ display: 'flex', gap: 4, marginTop: 4 }}>
                                {Number(c.turn_count) > 0 && (
                                  <span style={{ fontSize: 9.5, fontWeight: 700, color: '#4F46E5', background: '#EEF2FF', padding: '1px 5px', borderRadius: 4, border: '1px solid #C7D2FE', whiteSpace: 'nowrap' }}>
                                    {c.turn_count} turns
                                  </span>
                                )}
                                {c.recording_url && (
                                  <span style={{ fontSize: 9.5, fontWeight: 700, color: '#A4285E', background: '#FCE7F3', padding: '1px 5px', borderRadius: 4, border: '1px solid #FBCFE8', display: 'inline-flex', alignItems: 'center', gap: 3, whiteSpace: 'nowrap' }}>
                                    <Volume2 size={9} /> Audio
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td>
                          <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 2, whiteSpace: 'nowrap' }}>
                            {c.from_phone && (
                              <span style={{ color: '#64748B', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                <Phone size={10} /> From: {c.from_phone}
                              </span>
                            )}
                            <span style={{ color: '#1E293B', fontWeight: 500, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                              <Phone size={10} /> To: {c.to_phone || c.phone || '—'}
                            </span>
                          </div>
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          {c.started_at ? `${dateLabel(c.started_at)} · ${timeLabel(c.started_at)}` : '—'}
                        </td>
                        <td style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>
                          {formatDuration(c.duration_secs)}
                        </td>
                        <td>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
                            <StatusChip status={c.status} />
                            {c.sentiment && <SentimentBadge sentiment={c.sentiment} />}
                            {c.outcome && (
                              <span style={{ fontSize: 10, fontWeight: 600, color: '#059669', background: '#ECFDF5', padding: '1px 5px', borderRadius: 4, whiteSpace: 'nowrap' }}>
                                {c.outcome}
                              </span>
                            )}
                            {c.recording_url && (
                              <span style={{ color: '#A4285E' }} title="Recording available">
                                <Volume2 size={13} />
                              </span>
                            )}
                          </div>
                          {isAdmin && c.transcript_summary && (
                            <div
                              title={c.transcript_summary}
                              style={{
                                fontSize: 11.5,
                                color: '#64748B',
                                marginTop: 4,
                                lineHeight: 1.45,
                                maxWidth: 360,
                                whiteSpace: 'normal',
                                wordBreak: 'break-word',
                                display: '-webkit-box',
                                WebkitLineClamp: 2,
                                WebkitBoxOrient: 'vertical',
                                overflow: 'hidden',
                              }}
                            >
                              {c.transcript_summary}
                            </div>
                          )}
                        </td>
                        <td style={{ textAlign: 'right', paddingRight: 20 }}>
                          <Link href={`/clinic/call-review/${c.id}`} className="co-btn co-btn-sm co-btn-primary" style={{ whiteSpace: 'nowrap' }}>
                            Review <ArrowUpRight size={12} />
                          </Link>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // Call Detail View (/clinic/call-review/:id)
  // ---------------------------------------------------------------------------
  if (detailQuery.isLoading) {
    return (
      <div className="clinic-os">
        <PageHead title="Call Review" />
        <Card><Spinner label="Loading conversation transcript and telephony data…" /></Card>
      </div>
    );
  }

  if (detailQuery.isError) {
    return (
      <div className="clinic-os">
        <PageHead title="Call Review" />
        <Card>
          <EmptyState title="Call record not found">
            <p className="co-sm co-mut">{detailQuery.error?.message}</p>
            <Link href="/clinic/call-review" className="co-btn co-btn-primary" style={{ marginTop: 12 }}>
              <ChevronLeft size={13} /> Back to Calls
            </Link>
          </EmptyState>
        </Card>
      </div>
    );
  }

  const call = detailQuery.data?.call;
  const relatedCalls = detailQuery.data?.related_calls || [];
  if (!call) return null;

  const turns = normalizeTranscriptTurns(call.transcript);
  const patientDisplayName = getContactDisplayName(call);

  // Check if there is an alternative Sarvam AI call for this patient with real turns or recording
  const sarvamAlt = relatedCalls.find(
    (c) => (c.provider || '').toLowerCase() === 'sarvam' && (Number(c.turn_count) > 0 || c.recording_url)
  );

  return (
    <div className="clinic-os">
      <PageHead
        title={patientDisplayName}
        subtitle={`${call.started_at ? datetimeLabel(call.started_at) : 'Call Record'} · Duration: ${formatDuration(call.duration_secs)}`}
      >
        <Link href="/clinic/call-review" className="co-btn co-btn-sm">
          <ChevronLeft size={13} /> Back to Calls
        </Link>
      </PageHead>

      {/* Prominent banner if viewing a simulation while a full Sarvam AI conversation exists */}
      {sarvamAlt && (call.provider || '').toLowerCase() === 'mock' && (
        <div
          style={{
            background: 'linear-gradient(135deg, #EEF2FF 0%, #E0E7FF 100%)',
            border: '1.5px solid #818CF8',
            borderRadius: 12,
            padding: '14px 18px',
            marginBottom: 16,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 16,
            boxShadow: '0 4px 12px rgba(99, 102, 241, 0.08)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{ background: '#4F46E5', color: '#fff', padding: 8, borderRadius: 10 }}>
              <Sparkles size={20} />
            </div>
            <div>
              <div style={{ fontWeight: 700, fontSize: 14, color: '#1E1B4B' }}>
                Looking for the Real AI Consultation with {patientDisplayName}?
              </div>
              <div style={{ fontSize: 12, color: '#4338CA', marginTop: 2 }}>
                This record is a {formatDuration(call.duration_secs)} {call.provider === 'mock' ? 'simulation' : 'manual dialer call'}. {patientDisplayName} has a complete <strong>Sarvam AI consultation</strong> ({formatDuration(sarvamAlt.duration_secs)}{sarvamAlt.turn_count > 0 ? `, ${sarvamAlt.turn_count} turns` : ''}) with full Hindi/English audio playback recorded on {datetimeLabel(sarvamAlt.started_at)}.
              </div>
            </div>
          </div>
          <Link
            href={`/clinic/call-review/${sarvamAlt.id}`}
            className="co-btn co-btn-primary"
            style={{
              background: '#4F46E5',
              borderColor: '#4338CA',
              whiteSpace: 'nowrap',
              padding: '8px 16px',
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Sparkles size={14} /> View Sarvam AI Call ({sarvamAlt.turn_count} turns) <ArrowUpRight size={14} />
          </Link>
        </div>
      )}

      <div className="co-split">
        <div className="co-grid" style={{ flex: 1 }}>
          {/* Telephony Transaction Card */}
          <Card>
            <CardHead title="Telephony Transaction Info" />
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12, marginTop: 4 }}>
              <div>
                <div className="co-label" style={{ marginBottom: 4 }}>Telephony Engine / Provider</div>
                <ProviderBadge provider={call.provider} />
              </div>
              <div>
                <div className="co-label" style={{ marginBottom: 4 }}>Call Direction</div>
                <DirectionBadge direction={call.direction} />
              </div>
              <div>
                <div className="co-label" style={{ marginBottom: 4 }}>Caller Number (From)</div>
                <div style={{ fontSize: 13, fontWeight: 600, color: '#1E293B' }}>{call.from_phone || '+917965852999'}</div>
              </div>
              <div>
                <div className="co-label" style={{ marginBottom: 4 }}>Destination Number (To)</div>
                <div style={{ fontSize: 13, fontWeight: 600, color: '#1E293B' }}>{call.to_phone || call.phone || '—'}</div>
              </div>
              <div>
                <div className="co-label" style={{ marginBottom: 4 }}>Call SID / Transaction ID</div>
                <code style={{ fontSize: 11, background: '#F1F5F9', padding: '2px 6px', borderRadius: 4, color: '#334155' }}>
                  {call.call_sid || '—'}
                </code>
              </div>
              <div>
                <div className="co-label" style={{ marginBottom: 4 }}>Interaction / Session UUID</div>
                <code style={{ fontSize: 11, background: '#F1F5F9', padding: '2px 6px', borderRadius: 4, color: '#334155' }}>
                  {call.conversation_id || '—'}
                </code>
              </div>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 14, paddingTop: 12, borderTop: '1px solid #F1F5F9' }}>
              <StatusChip status={call.status} />
              {call.sentiment && <SentimentBadge sentiment={call.sentiment} />}
              {call.outcome && (
                <span style={{ fontSize: 11, fontWeight: 600, color: '#059669', background: '#ECFDF5', padding: '2px 8px', borderRadius: 999 }}>
                  Outcome: {call.outcome}
                </span>
              )}
              {call.booking_type && <span className="co-chip co-c-n">{call.booking_type}</span>}
              {call.call_cost && <span className="co-chip co-c-n">Cost: ₹{call.call_cost}</span>}
            </div>
          </Card>

          {/* Audio Recording */}
          {isAdmin && (
          <Card>
            <CardHead title="Audio Recording Playback" />
            {call.recording_url ? (
              <AudioPlayer src={call.recording_url} />
            ) : (
              <div style={{ padding: '12px 14px', background: '#F8FAFC', borderRadius: 8, border: '1px solid #E2E8F0', marginTop: 4 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: '#475569', display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Volume2 size={14} /> Audio recording unavailable for this transaction
                </div>
                <div style={{ fontSize: 11.5, color: '#64748B', marginTop: 4 }}>
                  {(call.provider || '').toLowerCase() === 'plivo'
                    ? 'This was a direct telephony call placed via Plivo carrier. Real-time recording was not enabled on this outbound session.'
                    : (call.provider || '').toLowerCase() === 'mock'
                    ? 'This was a simulated test call executed in the browser dialer.'
                    : 'Audio media file not attached to this telephony session.'}
                </div>
              </div>
            )}
          </Card>
          )}

          {/* AI Clinical Summary */}
          {isAdmin && (
          <Card>
            <CardHead title="AI Clinical Summary & Discussion Notes" />
            {call.transcript_summary ? (
              <p style={{ fontSize: 13, lineHeight: 1.6, color: '#374151', whiteSpace: 'pre-wrap' }}>
                {call.transcript_summary}
              </p>
            ) : (
              <p className="co-sm co-mut">No AI summary generated for this call.</p>
            )}
          </Card>
          )}

          {/* Conversation Dialogue Transcript */}
          {isAdmin && (
          <Card>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <CardHead title="Full Conversation Transcript" hint={turns.length > 0 ? `${turns.length} message turn${turns.length === 1 ? '' : 's'}` : 'No turns'} />
              {call.recording_url && (
                <button
                  type="button"
                  className="co-btn co-btn-sm"
                  onClick={handleTranscribe}
                  disabled={isTranscribing}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11 }}
                >
                  <Sparkles size={12} className={isTranscribing ? 'animate-spin' : ''} />
                  {isTranscribing ? 'Transcribing with AI…' : 'AI Transcribe Audio'}
                </button>
              )}
            </div>
            {turns.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 8 }}>
                {turns.map((t) => {
                  const agentDisplayName = call.agent_name || (call.provider === 'sarvam' ? 'Aura AI' : 'Aura User');
                  const contactDisplayName =
                    (patientDisplayName && !/^(patient|unknown|unknown caller|unnamed patient)$/i.test(patientDisplayName))
                      ? patientDisplayName
                      : ((call.display_phone && call.display_phone !== '—' ? call.display_phone : (call.direction === 'inbound' ? call.from_phone : call.to_phone)) || 'Caller');
                  const isAgent = t.isAgent ?? (t.speaker.toLowerCase().includes('ai') || t.speaker.toLowerCase().includes('agent') || t.speaker.toLowerCase().includes('coordinator') || (call.agent_name && t.speaker === call.agent_name));
                  const speakerLabel = isAgent
                    ? (t.rawSpeaker && !/^(ai coordinator|aura ai \/ coordinator|agent)$/i.test(t.rawSpeaker) ? t.rawSpeaker : agentDisplayName)
                    : contactDisplayName;
                  return (
                    <div
                      key={t.id}
                      style={{
                        alignSelf: isAgent ? 'flex-end' : 'flex-start',
                        maxWidth: '85%',
                        background: isAgent ? '#FBE9F1' : '#FFFFFF',
                        color: isAgent ? '#831843' : '#1F2937',
                        border: isAgent ? '1px solid #F3D9E5' : '1px solid #E5E7EB',
                        borderRadius: isAgent ? '14px 14px 2px 14px' : '14px 14px 14px 2px',
                        padding: '10px 14px',
                        boxShadow: '0 1px 2px rgba(0,0,0,0.03)',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4, gap: 12 }}>
                        <span style={{ fontSize: 11, fontWeight: 700, color: isAgent ? '#A4285E' : '#2563EB' }}>
                          {speakerLabel}
                        </span>
                        {t.time && <span style={{ fontSize: 10, color: '#9CA3AF' }}>{t.time}</span>}
                      </div>
                      <div style={{ fontSize: 13, lineHeight: 1.5, whiteSpace: 'pre-wrap', fontWeight: 500 }}>
                        {t.text}
                      </div>
                      {t.indicText && (
                        <div style={{ fontSize: 11.5, lineHeight: 1.4, color: isAgent ? '#9D174D' : '#6B7280', marginTop: 5, borderTop: '1px dashed rgba(0,0,0,0.08)', paddingTop: 4 }}>
                          {t.indicText}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div style={{ padding: '24px 16px', textAlign: 'center', background: '#F8FAFC', borderRadius: 8, border: '1px solid #E2E8F0', marginTop: 8 }}>
                <MessageSquare size={24} style={{ color: '#94A3B8', margin: '0 auto 8px' }} />
                {call.duration_secs === 0 || ['busy', 'failed', 'no_answer', 'cancelled'].includes((call.status || '').toLowerCase()) ? (
                  <>
                    <div style={{ fontSize: 13, fontWeight: 600, color: '#475569' }}>
                      Call Not Connected · Duration 0:00 ({call.status ? call.status.toUpperCase() : 'NO ANSWER'})
                    </div>
                    <p className="co-sm co-mut" style={{ maxWidth: 440, margin: '4px auto 0' }}>
                      No conversation took place because the recipient line was busy or unanswered. AI conversational turns are recorded on connected calls.
                    </p>
                  </>
                ) : (
                  <>
                    <div style={{ fontSize: 13, fontWeight: 600, color: '#475569' }}>No AI Transcript for this Call</div>
                    <p className="co-sm co-mut" style={{ maxWidth: 440, margin: '4px auto 0' }}>
                      {(call.provider || '').toLowerCase() === 'plivo'
                        ? call.transcription_status === 'processing'
                          ? 'The call recording is ready and its transcript is being generated. This panel will refresh automatically.'
                          : call.transcription_status === 'failed'
                          ? `Transcript generation failed: ${call.transcription_error || 'Unknown error'}. Use “AI Transcribe Audio” above to retry.`
                          : call.recording_url
                          ? 'The call recording is ready. The transcript will be generated automatically.'
                          : 'Waiting for Plivo to finish the call recording. The transcript will be generated automatically when the recording is ready.'
                        : 'No automated transcript stream was logged for this session.'}
                    </p>
                  </>
                )}
              </div>
            )}
          </Card>
          )}
        </div>

        {/* Sidebar Actions */}
        <div style={{ width: 320, display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Related Calls for this patient */}
          {relatedCalls.length > 0 && (
            <Card>
              <CardHead title="Patient Call History" hint={`${relatedCalls.length + 1} sessions`} />
              <div className="co-list">
                {relatedCalls.map((rc) => (
                  <Link
                    key={rc.id}
                    href={`/clinic/call-review/${rc.id}`}
                    className="co-list-item"
                    style={{ textDecoration: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 12px' }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      {(rc.provider || '').toLowerCase() === 'sarvam' ? (
                        <Sparkles size={14} style={{ color: '#4F46E5' }} />
                      ) : (
                        <PhoneCall size={14} style={{ color: '#0284C7' }} />
                      )}
                      <div>
                        <div style={{ fontSize: 12, fontWeight: 600, color: '#1E293B' }}>
                          {(rc.provider || '').toLowerCase() === 'sarvam' ? 'Sarvam AI Call' : (rc.provider || '').toLowerCase() === 'mock' ? 'Simulation' : 'Plivo Call'} · {formatDuration(rc.duration_secs)}
                        </div>
                        <div style={{ fontSize: 10.5, color: '#64748B' }}>
                          {rc.started_at ? datetimeLabel(rc.started_at) : '—'}
                          {Number(rc.turn_count) > 0 ? ` · ${rc.turn_count} turns` : ''}
                        </div>
                      </div>
                    </div>
                    <ArrowUpRight size={13} style={{ color: '#94A3B8' }} />
                  </Link>
                ))}
              </div>
            </Card>
          )}

          <Card>
            <CardHead title="Patient Actions" />
            <div className="co-list">
              {call.lead_id ? (
                <Link href={`/clinic/patients/${call.lead_id}`} className="co-list-item" style={{ textDecoration: 'none', cursor: 'pointer' }}>
                  <User size={14} style={{ color: '#A4285E' }} />
                  <div>
                    <div className="co-strong">Open Patient 360</div>
                    <div className="co-xs co-mut">Clinical history, treatments, packages</div>
                  </div>
                </Link>
              ) : null}

              <Link href="/clinic/appointments" className="co-list-item" style={{ textDecoration: 'none', cursor: 'pointer' }}>
                <CalendarDays size={14} style={{ color: '#A4285E' }} />
                <div>
                  <div className="co-strong">Book Consultation</div>
                  <div className="co-xs co-mut">Schedule doctor visit at clinic</div>
                </div>
              </Link>

              <Link href="/clinic/inbox" className="co-list-item" style={{ textDecoration: 'none', cursor: 'pointer' }}>
                <MessageSquare size={14} style={{ color: '#A4285E' }} />
                <div>
                  <div className="co-strong">Omni-Channel Inbox</div>
                  <div className="co-xs co-mut">WhatsApp, emails, notes</div>
                </div>
              </Link>

              {call.recording_url && (
                <a href={call.recording_url} download className="co-list-item" style={{ cursor: 'pointer' }}>
                  <Download size={14} style={{ color: '#A4285E' }} />
                  <div>
                    <div className="co-strong">Download Recording</div>
                    <div className="co-xs co-mut">Save audio file locally</div>
                  </div>
                </a>
              )}
            </div>
          </Card>

          <Card>
            <CardHead title="Telephony Payload" hint="Plivo & Sarvam Metadata" />
            <details style={{ fontSize: 11, color: '#6B7280' }}>
              <summary className="co-sm co-mut" style={{ cursor: 'pointer', padding: '4px 0' }}>
                Inspect Raw JSON
              </summary>
              <pre
                style={{
                  marginTop: 8,
                  padding: 10,
                  background: '#F8FAFC',
                  border: '1px solid #E2E8F0',
                  borderRadius: 6,
                  overflow: 'auto',
                  maxHeight: 250,
                  fontSize: 10.5,
                  lineHeight: 1.4,
                }}
              >
                {JSON.stringify(call, null, 2)}
              </pre>
            </details>
          </Card>
        </div>
      </div>
    </div>
  );
}
