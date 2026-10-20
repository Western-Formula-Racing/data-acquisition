// video-stage.jsx — video + overlay composite at 1920×1080.
// Supports WebRTC WHEP (matches pecan/CarVideoFeed.tsx), an optional
// looping YouTube mockup background, or the striped placeholder.

const YT_VIDEO_ID = 'pN9GGU5J1iA';

function youtubeEmbedSrc() {
  const q = new URLSearchParams({
    autoplay: '1',
    mute: '1',
    controls: '0',
    modestbranding: '1',
    rel: '0',
    loop: '1',
    playlist: YT_VIDEO_ID,
    start: '6',
    playsinline: '1',
    enablejsapi: '1',
    disablekb: '1',
    fs: '0',
    iv_load_policy: '3',
    origin: location.origin,
  });
  return `https://www.youtube-nocookie.com/embed/${YT_VIDEO_ID}?${q.toString()}`;
}

function loadYouTubeIframeAPI() {
  if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
  if (window.__wfrYtApi) return window.__wfrYtApi;
  window.__wfrYtApi = new Promise((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prev === 'function') prev();
      if (window.YT && window.YT.Player) resolve(window.YT);
      else reject(new Error('YouTube API missing'));
    };
    if (!document.getElementById('wfr-yt-iframe-api')) {
      const s = document.createElement('script');
      s.id = 'wfr-yt-iframe-api';
      s.src = 'https://www.youtube.com/iframe_api';
      s.onerror = () => reject(new Error('YouTube API failed to load'));
      document.head.appendChild(s);
    }
  });
  return window.__wfrYtApi;
}

const ytCoverStyle = {
  position: 'absolute',
  width: '140%',
  height: '140%',
  left: '-20%',
  top: '-20%',
  border: 0,
  pointerEvents: 'none',
};

// Mockup background only. MediaMTX stays the live source when this is off.
function YoutubeBackdrop() {
  const hostRef = React.useRef(null);
  const [useIframe, setUseIframe] = React.useState(false);

  React.useEffect(() => {
    if (useIframe) return undefined;
    let cancelled = false;
    let player = null;
    let watch = 0;
    let fallbackTimer = 0;
    let seekArmed = false;
    let ready = false;

    const armFallback = () => {
      if (cancelled) return;
      try { player?.destroy(); } catch (_) {}
      player = null;
      setUseIframe(true);
    };

    fallbackTimer = setTimeout(() => {
      if (!ready) armFallback();
    }, 5000);

    loadYouTubeIframeAPI().then((YT) => {
      if (cancelled || !hostRef.current) return;
      const mount = document.createElement('div');
      hostRef.current.appendChild(mount);
      const w = hostRef.current.clientWidth || Math.round(1920 * 1.4);
      const h = hostRef.current.clientHeight || Math.round(1080 * 1.4);
      try {
      player = new YT.Player(mount, {
        host: 'https://www.youtube-nocookie.com',
        width: w,
        height: h,
        videoId: YT_VIDEO_ID,
        playerVars: {
          autoplay: 1,
          mute: 1,
          controls: 0,
          modestbranding: 1,
          rel: 0,
          loop: 1,
          playlist: YT_VIDEO_ID,
          start: 6,
          playsinline: 1,
          enablejsapi: 1,
          disablekb: 1,
          fs: 0,
          iv_load_policy: 3,
          origin: location.origin,
        },
        events: {
          onReady: (e) => {
            ready = true;
            clearTimeout(fallbackTimer);
            const frame = e.target.getIframe?.();
            if (frame) {
              frame.setAttribute('allow', 'autoplay; encrypted-media');
              frame.style.border = '0';
              frame.style.pointerEvents = 'none';
              frame.style.setProperty('width', '100%', 'important');
              frame.style.setProperty('height', '100%', 'important');
            }
            e.target.mute();
            e.target.seekTo(6, true);
            e.target.playVideo();
            setTimeout(() => { seekArmed = true; }, 1500);
          },
          onError: () => armFallback(),
          onStateChange: (e) => {
            if (e.data === YT.PlayerState.ENDED) {
              e.target.seekTo(6, true);
              e.target.playVideo();
            }
          },
        },
      });
      } catch (_) {
        armFallback();
        return;
      }
      watch = setInterval(() => {
        if (!seekArmed || !player || typeof player.getCurrentTime !== 'function') return;
        let t = 0;
        let state = -1;
        try {
          t = player.getCurrentTime() || 0;
          state = player.getPlayerState();
        } catch (_) { return; }
        const playing = state === YT.PlayerState.PLAYING || state === YT.PlayerState.BUFFERING;
        if (playing && t > 0.25 && t < 5.2) {
          player.seekTo(6, true);
        }
      }, 800);
    }).catch(() => armFallback());

    return () => {
      cancelled = true;
      clearTimeout(fallbackTimer);
      clearInterval(watch);
      try { player?.destroy(); } catch (_) {}
    };
  }, [useIframe]);

  return (
    <div style={{ position: 'absolute', inset: 0, overflow: 'hidden', pointerEvents: 'none' }}>
      {useIframe ? (
        <iframe
          title="Mockup background"
          src={youtubeEmbedSrc()}
          allow="autoplay; encrypted-media"
          style={ytCoverStyle}
        />
      ) : (
        <div ref={hostRef} style={ytCoverStyle} />
      )}
    </div>
  );
}

function VideoStage({ overlay, mediamtxHost, showPlaceholder = true, carNumber = 26, scale, youtubeBg = false }) {
  const videoRef = React.useRef(null);
  const [status, setStatus] = React.useState('placeholder');

  React.useEffect(() => {
    if (!mediamtxHost) { setStatus('placeholder'); return; }
    const whepUrl = `http://${mediamtxHost}:8889/car-camera/whep`;
    const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    let cancelled = false;
    setStatus('connecting');
    pc.ontrack = (e) => {
      if (videoRef.current) { videoRef.current.srcObject = e.streams[0]; setStatus('live'); }
    };
    pc.oniceconnectionstatechange = () => {
      if (['failed', 'disconnected'].includes(pc.iceConnectionState)) setStatus('offline');
    };
    pc.addTransceiver('video', { direction: 'recvonly' });
    (async () => {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await new Promise((r) => {
          if (pc.iceGatheringState === 'complete') return r();
          const to = setTimeout(r, 2500);
          pc.onicegatheringstatechange = () => {
            if (pc.iceGatheringState === 'complete') { clearTimeout(to); r(); }
          };
        });
        if (cancelled) return;
        const resp = await fetch(whepUrl, {
          method: 'POST', headers: { 'Content-Type': 'application/sdp' },
          body: pc.localDescription.sdp,
        });
        if (!resp.ok) throw new Error(`${resp.status}`);
        const answer = await resp.text();
        await pc.setRemoteDescription({ type: 'answer', sdp: answer });
      } catch {
        if (!cancelled) setStatus('offline');
      }
    })();
    return () => { cancelled = true; try { pc.close(); } catch {} };
  }, [mediamtxHost]);

  return (
    <div style={{
      position: 'relative', width: 1920, height: 1080, background: '#000',
      transformOrigin: 'top left',
      transform: scale ? `scale(${scale})` : undefined,
      overflow: 'hidden', flexShrink: 0,
    }}>
      <video ref={videoRef} autoPlay playsInline muted
        style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />

      {youtubeBg && <YoutubeBackdrop />}

      {/* Placeholder — visible when no video and the mockup clip is off */}
      {!youtubeBg && (status === 'placeholder' || status === 'connecting' || status === 'offline') && showPlaceholder && (
        <div style={{
          position: 'absolute', inset: 0,
          background: 'repeating-linear-gradient(135deg, #1a1a1c 0 18px, #161618 18px 36px)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
          <div style={{ textAlign: 'center', fontFamily: window.FONT.mono,
            color: 'rgba(255,255,255,0.3)', fontSize: 14, letterSpacing: 2 }}>
            <div style={{ fontSize: 11, marginBottom: 8, letterSpacing: 4 }}>[ VIDEO ]</div>
            <div>MediaMTX WHEP · car-camera</div>
            <div style={{ marginTop: 6, fontSize: 11 }}>
              {status === 'connecting' ? 'connecting…' :
                status === 'offline' ? 'no signal — OBS will composite live stream here' :
                'drop live car feed here'}
            </div>
          </div>
        </div>
      )}

      {overlay}
    </div>
  );
}

Object.assign(window, { VideoStage });
