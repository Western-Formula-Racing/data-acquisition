import { MicOff } from "lucide-react";
import { formatRtt, TONE_DOT, type LinkState } from "./useLinkState";
import { formatReading, type SignalReading } from "./liveHooks";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <span className="text-[11px] font-semibold uppercase tracking-wider text-sidebarfg">{title}</span>
      {children}
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2 text-sm">
      <span className="text-sidebarfg">{label}</span>
      <span className="font-footer text-white">{value}</span>
    </div>
  );
}

/**
 * Push-to-talk has nowhere to send voice yet, and browsers only allow the microphone on
 * HTTPS. It says so quietly rather than looking like it works.
 */
function PushToTalk() {
  const micAllowed = globalThis.isSecureContext === true && !!navigator.mediaDevices?.getUserMedia;
  const detail = micAllowed
    ? "There's no voice link to the car yet."
    : "There's no voice link to the car yet, and the microphone also needs this page on HTTPS.";
  return (
    <div className="flex items-center gap-3" title={detail}>
      <div
        role="img"
        aria-label="Push to talk, not set up yet"
        className="w-11 h-11 shrink-0 rounded-full flex items-center justify-center bg-data-textbox-bg border-[1px] border-sidebarfg/20 opacity-60"
      >
        <MicOff className="w-5 h-5 text-sidebarfg" />
      </div>
      <span className="text-xs text-sidebarfg">Not set up yet</span>
    </div>
  );
}

/**
 * The less glanceable things, off the video. Below it on a phone held upright, where the
 * 16:9 picture leaves room, and beside it otherwise.
 */
export default function SystemLinkPanel({ link, voltage }: Readonly<{ link: LinkState; voltage: SignalReading }>) {
  return (
    <aside className="shrink-0 max-h-[45%] md:max-h-none md:w-64 overflow-y-auto bg-sidebar p-4 grid grid-cols-2 md:grid-cols-1 content-start gap-x-6 gap-y-5 md:gap-y-6 border-t-[1px] md:border-t-0 md:border-l-[1px] border-sidebarfg/15">
      <Section title="Link">
        <div className="flex items-center gap-2">
          <span className={`w-2.5 h-2.5 rounded-full ${TONE_DOT[link.tone]}`} />
          <span className="font-footer text-base text-white">{link.label}</span>
        </div>
        <Stat label="Packets/sec" value={link.received === null ? "—" : String(link.received)} />
        <Stat label="Lost/sec" value={link.missing === null ? "—" : String(link.missing)} />
        <Stat label="Round trip" value={formatRtt(link.rttMs)} />
      </Section>

      <Section title="Pack voltage">
        <span className={`font-footer text-3xl leading-none text-white ${voltage.fresh ? "" : "opacity-40"}`}>
          {voltage.value === null ? "—" : formatReading(voltage.value)}
          <span className="ml-1 text-sm text-sidebarfg">V</span>
        </span>
      </Section>

      <Section title="Push to talk">
        <PushToTalk />
      </Section>
    </aside>
  );
}
