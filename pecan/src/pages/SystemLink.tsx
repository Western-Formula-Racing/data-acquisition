import { useEffect, useRef, useState, type RefObject } from "react";
import { useOutletContext } from "react-router";
import { Maximize2, Minimize2, PanelRightOpen, Settings2 } from "lucide-react";
import CarVideoFeed from "../components/CarVideoFeed";
import type { SettingsTab } from "../components/SettingsModal";
import GForceOverlay from "../components/systemlink/GForceOverlay";
import SpeedOverlay from "../components/systemlink/SpeedOverlay";
import SystemLinkPanel from "../components/systemlink/SystemLinkPanel";
import { CAR_PI_TEMP_SIGNAL, CAR_PI_WARM_C, formatReading, HV_ON_V, useSignalReading } from "../components/systemlink/liveHooks";
import { formatRtt, TONE_DOT, useLinkState, type LinkState } from "../components/systemlink/useLinkState";
import { sameSignal, setSystemLinkConfig, useSystemLinkConfig, type SignalRef } from "../lib/systemLinkConfig";
import { getActiveDbcSignals } from "../utils/canProcessor";

interface AppOutletContext {
  openSettings?: (tab?: SettingsTab) => void;
}

/** Whether `ref` is the fullscreen element, and a toggle. Null where fullscreen isn't offered (iPhone). */
function useFullscreen(ref: RefObject<HTMLElement | null>) {
  const [isFullscreen, setIsFullscreen] = useState(false);
  useEffect(() => {
    const onChange = () => setIsFullscreen(document.fullscreenElement !== null && document.fullscreenElement === ref.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, [ref]);

  if (!document.fullscreenEnabled) return null;
  const toggle = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void ref.current?.requestFullscreen().catch(() => {});
  };
  return { isFullscreen, toggle };
}

// The camera presets are all 16:9.
const VIDEO_ASPECT = 16 / 9;
/** Below this, overlays would cover too much of the picture, so they go in the black bars. */
const MIN_PICTURE_HEIGHT_PX = 320;

interface Insets {
  left: number;
  right: number;
  bottom: number;
}

/**
 * How far in from `ref`'s edges the letterboxed picture starts, so overlays can sit on its
 * corners. A phone held upright shows only a thin picture, so there they stay at the edges.
 */
function usePictureInsets(ref: RefObject<HTMLElement | null>): Insets {
  const [insets, setInsets] = useState<Insets>({ left: 0, right: 0, bottom: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const { clientWidth: w, clientHeight: h } = el;
      const pictureHeight = Math.min(h, w / VIDEO_ASPECT);
      const pictureWidth = Math.min(w, h * VIDEO_ASPECT);
      const next =
        pictureHeight < MIN_PICTURE_HEIGHT_PX
          ? { left: 0, right: 0, bottom: 0 }
          : { left: (w - pictureWidth) / 2, right: (w - pictureWidth) / 2, bottom: (h - pictureHeight) / 2 };
      setInsets((prev) =>
        prev.left === next.left && prev.right === next.right && prev.bottom === next.bottom ? prev : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return insets;
}

function StripButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="p-1.5 text-white/75 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
      style={{ borderRadius: 6 }}
    >
      {children}
    </button>
  );
}

/** Link state as one line of text, e.g. "Connected · 4.2 ms". */
function LinkSummary({ link }: { link: LinkState }) {
  const details: string[] = [];
  if (link.carLinked) {
    if (link.rttMs !== null) details.push(formatRtt(link.rttMs));
    if ((link.missing ?? 0) > 0) details.push(`${link.missing} lost/s`);
  }
  return (
    <div className="flex items-center gap-2 min-w-0">
      <span className={`w-2 h-2 shrink-0 rounded-full ${TONE_DOT[link.tone]}`} />
      <span className="truncate">
        {link.label}
        {details.length > 0 && <span className="text-white/60"> · {details.join(" · ")}</span>}
      </span>
    </div>
  );
}

/**
 * The car's camera, full size, with speed, pedals and g-force laid over it. Link state is a
 * line of text across the top. The side panel, if chosen, holds the rest.
 */
export default function SystemLink() {
  const config = useSystemLinkConfig();
  const link = useLinkState();
  const voltage = useSignalReading(config.voltage);
  const piTemp = useSignalReading(CAR_PI_TEMP_SIGNAL);
  const signals = getActiveDbcSignals();
  const inDbc = (ref: SignalRef) => signals.some((s) => sameSignal(s, ref));
  const outlet = useOutletContext<AppOutletContext | undefined>();
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const fullscreen = useFullscreen(rootRef);
  const insets = usePictureInsets(stageRef);
  const showPanel = config.layout === "panel";

  const openSettings = () => {
    // The modal lives outside this element, so it can't show over fullscreen.
    if (document.fullscreenElement) void document.exitFullscreen();
    outlet?.openSettings?.("system-link");
  };

  return (
    <div ref={rootRef} className="relative flex flex-col md:flex-row w-full h-full overflow-hidden bg-black">
      <div ref={stageRef} className="relative flex-1 min-w-0 min-h-0">
        {/* Quality changes restart the car's stream for every viewer, so they stay on the Comms page. */}
        <CarVideoFeed bare allowQualityChange={false} />

        <div className="absolute inset-x-0 top-0 z-10 flex items-start justify-between gap-3 px-3 pt-2 pb-8 bg-gradient-to-b from-black/60 to-transparent text-xs sm:text-sm text-white/90 [text-shadow:0_1px_2px_rgba(0,0,0,0.8)] pointer-events-none">
          <div className="min-w-0 pt-1.5">{!showPanel && <LinkSummary link={link} />}</div>
          <div className="flex items-center gap-1 shrink-0 pointer-events-auto">
            {!showPanel && piTemp.value !== null && piTemp.value >= CAR_PI_WARM_C && (
              <span className="mr-2 whitespace-nowrap text-amber-300" title="The car Pi slows itself down at 80 °C">
                Car Pi {piTemp.value.toFixed(0)} °C
              </span>
            )}
            {!showPanel && (
              <span className={`mr-2 whitespace-nowrap ${voltage.fresh ? "" : "text-white/50"}`} title={config.voltage.signalName}>
                {voltage.value !== null && voltage.value < HV_ON_V
                  ? "HV off"
                  : `Pack ${voltage.value === null ? "—" : formatReading(voltage.value)} V`}
              </span>
            )}
            {fullscreen && (
              <StripButton label={fullscreen.isFullscreen ? "Exit full screen" : "Full screen"} onClick={fullscreen.toggle}>
                {fullscreen.isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
              </StripButton>
            )}
            {outlet?.openSettings && (
              <StripButton label="System Link settings" onClick={openSettings}>
                <Settings2 className="w-4 h-4" />
              </StripButton>
            )}
            {/* Farthest right, where the panel's own close button sits once it's open. */}
            {!showPanel && (
              <StripButton label="Show side panel" onClick={() => setSystemLinkConfig({ ...config, layout: "panel" })}>
                <PanelRightOpen className="w-4 h-4" />
              </StripButton>
            )}
          </div>
        </div>

        {/* Left and right columns match, so speed stays centred and clear of the tools button. */}
        <div
          className="absolute z-10 grid grid-cols-[1fr_auto_1fr] items-end gap-2 p-2 sm:p-3 pointer-events-none"
          style={insets}
        >
          <div className="justify-self-start pointer-events-auto">
            <GForceOverlay config={config} inDbc={inDbc(config.lateral) && inDbc(config.longitudinal)} />
          </div>
          <div className="pointer-events-auto">
            <SpeedOverlay config={config} signals={signals} showTrace={!showPanel} />
          </div>
          <div />
        </div>
      </div>

      {showPanel && (
        <SystemLinkPanel
          link={link}
          config={config}
          signals={signals}
          onClose={() => setSystemLinkConfig({ ...config, layout: "overlay" })}
        />
      )}
    </div>
  );
}
