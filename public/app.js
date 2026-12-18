(function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* Config                                                              */
  /* ------------------------------------------------------------------ */

  // All WebRTC ICE servers come from this one object.
  // STUN alone works for most home networks. Strict NATs and mobile carriers need TURN:
  // uncomment the TURN entry below and fill in your own server (for example Metered, Twilio, or coturn).
  const ICE_SERVERS_CONFIG = {
    iceServers: [
      { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }
      // , {
      //   urls: ['turn:YOUR_TURN_HOST:3478?transport=udp', 'turns:YOUR_TURN_HOST:5349?transport=tcp'],
      //   username: 'YOUR_TURN_USERNAME',
      //   credential: 'YOUR_TURN_PASSWORD'
      // }
    ]
  };

  const MAX_MESSAGE_LENGTH = 1000;
  const MAX_INTERESTS = 5;
  const MAX_INTEREST_LENGTH = 24;
  const MAX_MESSAGES_IN_LOG = 300;
  const TYPING_IDLE_MS = 1800;
  const PARTNER_TYPING_TIMEOUT_MS = 4500;

  /* ------------------------------------------------------------------ */
  /* Banner helpers (defined by the inline script in index.html)         */
  /* ------------------------------------------------------------------ */

  const banner = {
    show: function (message, kind) { if (window.__showBanner) window.__showBanner(message, kind); },
    hide: function (kind) { if (window.__hideBanner) window.__hideBanner(kind); }
  };

  function byId(id) {
    const node = document.getElementById(id);
    if (!node) throw new Error('Missing element #' + id);
    return node;
  }

  try {
    init();
    window.__appReady = true;
  } catch (err) {
    console.error(err);
    banner.show('The app could not start (' + (err && err.message ? err.message : err) + '). Reload the page.', 'fatal');
  }

  function init() {
    /* -------------------------- Elements -------------------------- */
    const lobby = byId('lobby');
    const lobbyForm = byId('lobby-form');
    const interestInput = byId('interest-input');
    const guidelinesCheck = byId('guidelines-check');
    const lobbyError = byId('lobby-error');
    const startBtn = byId('start-btn');

    const chat = byId('chat');
    const statusText = byId('status-text');
    const remoteWrap = byId('remote-wrap');
    const remoteVideo = byId('remote-video');
    const localVideo = byId('local-video');
    const remoteCaption = byId('remote-caption');
    const blurOverlay = byId('blur-overlay');
    const mediaError = byId('media-error');
    const mediaErrorText = byId('media-error-text');
    const retryMediaBtn = byId('retry-media-btn');
    const switchTextBtn = byId('switch-text-btn');
    const muteBtn = byId('mute-btn');
    const cameraBtn = byId('camera-btn');

    const messagesEl = byId('messages');
    const typingIndicator = byId('typing-indicator');
    const messageForm = byId('message-form');
    const messageInput = byId('message-input');
    const charCount = byId('char-count');
    const sendBtn = byId('send-btn');

    const stopBtn = byId('stop-btn');
    const nextBtn = byId('next-btn');
    const reportBtn = byId('report-btn');

    const reportModal = byId('report-modal');
    const reportForm = byId('report-form');
    const reportReason = byId('report-reason');
    const reportDetails = byId('report-details');
    const reportCancel = byId('report-cancel');

    /* --------------------------- State ---------------------------- */
    const state = {
      socket: null,
      mode: 'text',
      interests: [],
      phase: 'lobby', // lobby | searching | connected | ended | error
      sessionId: null,
      searchToken: 0,
      pc: null,
      localStream: null,
      pendingCandidates: [],
      micOn: true,
      camOn: true,
      typingSent: false,
      typingTimer: null,
      partnerTypingTimer: null
    };

    /* --------------------------- Utils ---------------------------- */
    function formatTime(ts) {
      try {
        return new Date(ts || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      } catch (e) {
        return '';
      }
    }

    function parseInterests(raw) {
      const seen = new Set();
      const out = [];
      String(raw || '').split(',').forEach(function (part) {
        const tag = part.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, MAX_INTEREST_LENGTH);
        if (!tag || seen.has(tag) || out.length >= MAX_INTERESTS) return;
        seen.add(tag);
        out.push(tag);
      });
      return out;
    }

    function selectedMode() {
      const checked = document.querySelector('input[name="mode"]:checked');
      return checked ? checked.value : 'text';
    }

    function showLobbyError(message) {
      lobbyError.textContent = message;
      lobbyError.classList.remove('hidden');
    }

    function hideLobbyError() {
      lobbyError.textContent = '';
      lobbyError.classList.add('hidden');
    }

    /* ------------------------ Chat log (XSS-safe) ------------------------ */
    function scrollToBottom(force) {
      const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 90;
      if (force || nearBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    function trimLog() {
      while (messagesEl.children.length > MAX_MESSAGES_IN_LOG) messagesEl.removeChild(messagesEl.firstChild);
    }

    function addSystem(text) {
      const row = document.createElement('div');
      row.className = 'msg msg-system';
      row.textContent = text;
      messagesEl.appendChild(row);
      trimLog();
      scrollToBottom(false);
    }

    function addMessage(kind, text, ts) {
      const row = document.createElement('div');
      row.className = 'msg msg-' + kind;

      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      bubble.textContent = text;

      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = kind === 'me' ? 'You' : 'Stranger';
      const time = document.createElement('span');
      time.className = 'time';
      time.textContent = formatTime(ts);
      meta.appendChild(who);
      meta.appendChild(time);

      row.appendChild(bubble);
      row.appendChild(meta);
      messagesEl.appendChild(row);
      trimLog();
      scrollToBottom(kind === 'me');
    }

    function clearMessages() {
      while (messagesEl.firstChild) messagesEl.removeChild(messagesEl.firstChild);
    }

    /* -------------------------- Phase / UI -------------------------- */
    function setPhase(phase, status) {
      state.phase = phase;
      chat.dataset.phase = phase === 'lobby' ? 'searching' : phase;
      if (status) {
        statusText.textContent = status;
        remoteCaption.textContent = status;
      }
      const connected = phase === 'connected';
      messageInput.disabled = !connected;
      sendBtn.disabled = !connected;
      reportBtn.disabled = !connected;
      if (!connected) {
        hidePartnerTyping();
        messageInput.value = '';
        updateCharCount();
      }
    }

    function applyMode() {
      chat.dataset.mode = state.mode;
    }

    function updateMediaButtons() {
      const hasStream = !!state.localStream;
      muteBtn.disabled = !hasStream;
      cameraBtn.disabled = !hasStream || state.mode !== 'video';
      muteBtn.textContent = state.micOn ? 'Mute mic' : 'Unmute mic';
      muteBtn.setAttribute('aria-pressed', String(!state.micOn));
      muteBtn.classList.toggle('is-off', !state.micOn);
      cameraBtn.textContent = state.camOn ? 'Turn camera off' : 'Turn camera on';
      cameraBtn.setAttribute('aria-pressed', String(!state.camOn));
      cameraBtn.classList.toggle('is-off', !state.camOn);
    }

    function updateCharCount() {
      const length = messageInput.value.length;
      charCount.textContent = length + '/' + MAX_MESSAGE_LENGTH;
      charCount.classList.toggle('hidden', length < 800);
    }

    function hideMediaError() {
      mediaError.classList.add('hidden');
      mediaErrorText.textContent = '';
    }

    function showMediaError(message) {
      mediaErrorText.textContent = message;
      mediaError.classList.remove('hidden');
    }

    function resetBlur() {
      remoteWrap.classList.remove('is-blurred');
      blurOverlay.classList.add('hidden');
    }

    function applyBlur() {
      remoteWrap.classList.add('is-blurred');
      blurOverlay.classList.remove('hidden');
    }

    /* ------------------------ Typing indicator ------------------------ */
    function hidePartnerTyping() {
      clearTimeout(state.partnerTypingTimer);
      typingIndicator.classList.add('hidden');
    }

    function showPartnerTyping() {
      typingIndicator.classList.remove('hidden');
      clearTimeout(state.partnerTypingTimer);
      state.partnerTypingTimer = setTimeout(hidePartnerTyping, PARTNER_TYPING_TIMEOUT_MS);
    }

    function sendTyping(isTyping) {
      if (!state.socket || state.phase !== 'connected') return;
      if (state.typingSent === isTyping) return;
      state.typingSent = isTyping;
      state.socket.emit('typing', { isTyping: isTyping });
    }

    function clearTypingTimers() {
      clearTimeout(state.typingTimer);
      state.typingTimer = null;
      state.typingSent = false;
      hidePartnerTyping();
    }

    /* ----------------------- Media + WebRTC cleanup ----------------------- */
    function teardownPeer() {
      const pc = state.pc;
      state.pc = null;
      state.pendingCandidates = [];
      if (pc) {
        pc.ontrack = null;
        pc.onicecandidate = null;
        pc.onconnectionstatechange = null;
        try { pc.close(); } catch (e) { /* already closed */ }
      }
      try { remoteVideo.srcObject = null; } catch (e) { /* ignore */ }
    }

    function stopLocalMedia() {
      const stream = state.localStream;
      state.localStream = null;
      if (stream) {
        stream.getTracks().forEach(function (track) {
          try { track.stop(); } catch (e) { /* ignore */ }
        });
      }
      try { localVideo.srcObject = null; } catch (e) { /* ignore */ }
      state.micOn = true;
      state.camOn = true;
      updateMediaButtons();
    }

    // Closes the peer connection, stops camera and mic, and clears per-session UI.
    function endSession() {
      state.sessionId = null;
      teardownPeer();
      stopLocalMedia();
      clearTypingTimers();
      resetBlur();
    }

    /* ----------------------------- getUserMedia ----------------------------- */
    function describeMediaError(err) {
      const name = err && err.name ? err.name : '';
      const what = state.mode === 'video' ? 'camera and microphone' : 'microphone';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
        return 'Access to your ' + what + ' was blocked. Allow it in your browser\'s site settings, then try again, or switch to text chat.';
      }
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
        return 'No ' + what + ' was found. Plug one in and try again, or switch to text chat.';
      }
      if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
        return 'Your ' + what + ' is in use by another app or tab. Close it and try again, or switch to text chat.';
      }
      if (err && err.code === 'NO_MEDIA_API') {
        return 'This browser or connection cannot use the ' + what + '. Open the site over HTTPS in a current browser, or switch to text chat.';
      }
      return 'Could not start your ' + what + '. Try again, or switch to text chat.';
    }

    function acquireMedia(mode) {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        const err = new Error('Media devices are not available');
        err.code = 'NO_MEDIA_API';
        return Promise.reject(err);
      }
      const constraints = {
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: mode === 'video' ? { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' } : false
      };
      return navigator.mediaDevices.getUserMedia(constraints);
    }

    /* ---------------------------- Search flow ---------------------------- */
    function startSearch() {
      const token = ++state.searchToken;
      endSession();
      hideMediaError();
      clearMessages();
      setPhase('searching', 'Looking for a stranger...');

      function emitFind() {
        if (token !== state.searchToken || !state.socket) return;
        state.socket.emit('find-partner', {
          mode: state.mode,
          interests: state.interests,
          requestId: token
        });
      }

      if (state.mode === 'text') {
        emitFind();
        return;
      }

      acquireMedia(state.mode).then(function (stream) {
        if (token !== state.searchToken || state.phase !== 'searching') {
          stream.getTracks().forEach(function (track) { track.stop(); });
          return;
        }
        state.localStream = stream;
        localVideo.srcObject = stream;
        updateMediaButtons();
        emitFind();
      }).catch(function (err) {
        if (token !== state.searchToken) return;
        console.warn('getUserMedia failed:', err);
        if (state.socket) state.socket.emit('stop-search');
        setPhase('error', 'Camera or microphone unavailable');
        showMediaError(describeMediaError(err));
        addSystem('Could not start your ' + (state.mode === 'video' ? 'camera and microphone' : 'microphone') + '.');
      });
    }

    function backToLobby() {
      state.searchToken++;
      if (state.socket) state.socket.emit('stop-search');
      endSession();
      hideMediaError();
      clearMessages();
      setPhase('lobby');
      chat.classList.add('hidden');
      lobby.classList.remove('hidden');
      hideLobbyError();
      window.scrollTo(0, 0);
    }

    function showChat() {
      lobby.classList.add('hidden');
      chat.classList.remove('hidden');
      applyMode();
      updateMediaButtons();
    }

    /* ------------------------------ WebRTC ------------------------------ */
    function playRemote() {
      const attempt = remoteVideo.play();
      if (attempt && typeof attempt.catch === 'function') {
        attempt.catch(function () {
          addSystem('Tap the video area to start hearing the stranger.');
          remoteWrap.addEventListener('click', function () {
            remoteVideo.play().catch(function () { /* still blocked */ });
          }, { once: true });
        });
      }
    }

    function createPeer(initiator, sid) {
      if (typeof RTCPeerConnection !== 'function') {
        addSystem('This browser does not support voice or video. Switch to text chat.');
        return;
      }
      const pc = new RTCPeerConnection(ICE_SERVERS_CONFIG);
      state.pc = pc;
      state.pendingCandidates = [];

      state.localStream.getTracks().forEach(function (track) {
        pc.addTrack(track, state.localStream);
      });

      let fallbackStream = null;
      pc.ontrack = function (event) {
        if (state.pc !== pc) return;
        let stream = event.streams && event.streams[0];
        if (!stream) {
          if (!fallbackStream) fallbackStream = new MediaStream();
          fallbackStream.addTrack(event.track);
          stream = fallbackStream;
        }
        if (remoteVideo.srcObject !== stream) remoteVideo.srcObject = stream;
        playRemote();
      };

      pc.onicecandidate = function (event) {
        if (!event.candidate || state.pc !== pc || state.sessionId !== sid || !state.socket) return;
        state.socket.emit('webrtc-ice-candidate', { sessionId: sid, candidate: event.candidate });
      };

      pc.onconnectionstatechange = function () {
        if (state.pc !== pc) return;
        if (pc.connectionState === 'failed') {
          addSystem('The audio/video link failed. This can happen on strict networks. Press Next to try someone else.');
        }
      };

      if (initiator) {
        pc.createOffer().then(function (offer) {
          return pc.setLocalDescription(offer);
        }).then(function () {
          if (state.pc !== pc || state.sessionId !== sid || !state.socket) return;
          state.socket.emit('webrtc-offer', { sessionId: sid, sdp: pc.localDescription });
        }).catch(function (err) {
          console.warn('Offer failed:', err);
          if (state.pc === pc) addSystem('Could not start the audio/video link. Press Next to try again.');
        });
      }
    }

    function flushPendingCandidates(pc) {
      const queued = state.pendingCandidates;
      state.pendingCandidates = [];
      return queued.reduce(function (chain, candidate) {
        return chain.then(function () {
          if (state.pc !== pc) return null;
          return pc.addIceCandidate(candidate).catch(function (err) {
            console.warn('Buffered ICE candidate rejected:', err);
          });
        });
      }, Promise.resolve());
    }

    /* ----------------------------- Reporting ----------------------------- */
    function openReport() {
      if (state.phase !== 'connected') return;
      reportReason.value = 'sexual';
      reportDetails.value = '';
      reportModal.classList.remove('hidden');
      reportReason.focus();
    }

    function closeReport() {
      reportModal.classList.add('hidden');
      if (!chat.classList.contains('hidden')) nextBtn.focus();
    }

    /* ------------------------------ Socket ------------------------------ */
    function connectSocket() {
      if (typeof io !== 'function') {
        banner.show('The real-time library did not load. Reload the page.', 'fatal');
        showLobbyError('Cannot connect to the server right now. Reload the page and try again.');
        return;
      }
      const socket = io({ reconnection: true, reconnectionDelayMax: 5000 });
      state.socket = socket;

      socket.on('connect', function () {
        banner.hide('connection');
      });

      socket.on('connect_error', function () {
        banner.show('Cannot reach the server. Retrying...', 'connection');
      });

      socket.on('disconnect', function (reason) {
        if (reason === 'io client disconnect') return;
        banner.show('Connection lost. Reconnecting...', 'connection');
        if (state.phase === 'searching' || state.phase === 'connected') {
          endSession();
          setPhase('ended', 'Connection lost');
          addSystem('Connection lost. When you are back online, press Next to find a stranger.');
        }
      });

      socket.on('online-count', function (count) {
        const text = Number(count).toLocaleString();
        document.querySelectorAll('.js-online-count').forEach(function (node) { node.textContent = text; });
      });

      socket.on('searching', function () {
        if (state.phase === 'searching') setPhase('searching', 'Looking for a stranger...');
      });

      socket.on('partner-found', function (data) {
        if (!data || data.requestId !== state.searchToken || state.phase !== 'searching') return;
        if (state.mode !== 'text' && !state.localStream) return;

        state.sessionId = data.sessionId;
        state.pendingCandidates = [];
        setPhase('connected', 'Connected to a stranger');

        const shared = Array.isArray(data.commonInterests) ? data.commonInterests : [];
        if (shared.length) addSystem('You both like: ' + shared.join(', ') + '. Say hi!');
        else addSystem('You are connected. Say hi!');

        if (state.mode === 'video') applyBlur();
        if (state.mode !== 'text') createPeer(!!data.initiator, data.sessionId);
        if (state.mode === 'text') messageInput.focus();
      });

      socket.on('partner-disconnected', function (data) {
        if (!data || data.sessionId !== state.sessionId || state.phase !== 'connected') return;
        endSession();
        setPhase('ended', 'Stranger disconnected');
        addSystem('Stranger disconnected. Press Next to meet someone new.');
      });

      socket.on('receive-message', function (data) {
        if (!data || data.sessionId !== state.sessionId || state.phase !== 'connected') return;
        hidePartnerTyping();
        addMessage('stranger', String(data.text || '').slice(0, MAX_MESSAGE_LENGTH), data.ts);
      });

      socket.on('partner-typing', function (data) {
        if (!data || data.sessionId !== state.sessionId || state.phase !== 'connected') return;
        if (data.isTyping) showPartnerTyping();
        else hidePartnerTyping();
      });

      socket.on('webrtc-offer', function (data) {
        if (!data || !data.sdp || data.sessionId !== state.sessionId || !state.pc) return;
        const pc = state.pc;
        const sid = state.sessionId;
        pc.setRemoteDescription(new RTCSessionDescription(data.sdp)).then(function () {
          return flushPendingCandidates(pc);
        }).then(function () {
          if (state.pc !== pc) return null;
          return pc.createAnswer();
        }).then(function (answer) {
          if (!answer || state.pc !== pc) return null;
          return pc.setLocalDescription(answer);
        }).then(function () {
          if (state.pc !== pc || state.sessionId !== sid || !state.socket || !pc.localDescription) return;
          state.socket.emit('webrtc-answer', { sessionId: sid, sdp: pc.localDescription });
        }).catch(function (err) {
          console.warn('Handling offer failed:', err);
          if (state.pc === pc) addSystem('Could not set up the audio/video link. Press Next to try again.');
        });
      });

      socket.on('webrtc-answer', function (data) {
        if (!data || !data.sdp || data.sessionId !== state.sessionId || !state.pc) return;
        const pc = state.pc;
        if (pc.signalingState !== 'have-local-offer') return;
        pc.setRemoteDescription(new RTCSessionDescription(data.sdp)).then(function () {
          return flushPendingCandidates(pc);
        }).catch(function (err) {
          console.warn('Handling answer failed:', err);
        });
      });

      socket.on('webrtc-ice-candidate', function (data) {
        if (!data || !data.candidate || data.sessionId !== state.sessionId || !state.pc) return;
        const pc = state.pc;
        // Buffer until the remote description exists; adding earlier throws.
        if (!pc.remoteDescription || !pc.remoteDescription.type) {
          state.pendingCandidates.push(data.candidate);
          return;
        }
        pc.addIceCandidate(data.candidate).catch(function (err) {
          console.warn('ICE candidate rejected:', err);
        });
      });

      socket.on('rate-limited', function (data) {
        const message = data && data.message ? String(data.message) : 'Slow down a little.';
        if (data && data.event === 'find-partner' && state.phase === 'searching') {
          setPhase('ended', 'Slow down');
        }
        addSystem(message);
      });

      socket.on('report-received', function (data) {
        addSystem(data && data.message ? String(data.message) : 'Report sent.');
      });
    }

    /* --------------------------- DOM event wiring --------------------------- */
    guidelinesCheck.addEventListener('change', function () {
      startBtn.disabled = !guidelinesCheck.checked;
      if (guidelinesCheck.checked) hideLobbyError();
    });
    startBtn.disabled = !guidelinesCheck.checked; // browsers can restore a checked box on refresh

    lobbyForm.addEventListener('submit', function (event) {
      event.preventDefault();
      if (!guidelinesCheck.checked) {
        showLobbyError('Please confirm you are 18 or older and agree to the Community Guidelines.');
        return;
      }
      if (!state.socket) {
        showLobbyError('Cannot connect to the server right now. Reload the page and try again.');
        return;
      }
      hideLobbyError();
      state.mode = selectedMode();
      state.interests = parseInterests(interestInput.value);
      showChat();
      startSearch();
    });

    nextBtn.addEventListener('click', function () {
      startSearch();
    });

    stopBtn.addEventListener('click', function () {
      backToLobby();
    });

    reportBtn.addEventListener('click', openReport);
    reportCancel.addEventListener('click', closeReport);
    reportModal.addEventListener('click', function (event) {
      if (event.target === reportModal) closeReport();
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !reportModal.classList.contains('hidden')) closeReport();
    });

    reportForm.addEventListener('submit', function (event) {
      event.preventDefault();
      if (state.phase !== 'connected' || !state.socket) {
        closeReport();
        return;
      }
      state.socket.emit('report-partner', {
        reason: reportReason.value,
        details: reportDetails.value.slice(0, 300)
      });
      reportModal.classList.add('hidden');
      state.searchToken++; // ignore any in-flight match for the old search
      endSession();
      setPhase('ended', 'You left this chat');
      addSystem('You reported this stranger and were disconnected. Press Next to meet someone new.');
      nextBtn.focus();
    });

    messageForm.addEventListener('submit', function (event) {
      event.preventDefault();
      if (state.phase !== 'connected' || !state.socket) return;
      const text = messageInput.value.trim().slice(0, MAX_MESSAGE_LENGTH);
      if (!text) return;
      messageInput.value = '';
      updateCharCount();
      clearTimeout(state.typingTimer);
      sendTyping(false);
      const sid = state.sessionId;
      addMessage('me', text, Date.now());
      state.socket.emit('send-message', { text: text }, function (res) {
        if (res && res.ok === false && sid === state.sessionId) {
          addSystem(res.error === 'rate-limited'
            ? 'Your last message was not delivered because you are sending too fast.'
            : 'Your last message was not delivered.');
        }
      });
    });

    messageInput.addEventListener('input', function () {
      updateCharCount();
      if (state.phase !== 'connected') return;
      if (messageInput.value.trim()) {
        sendTyping(true);
        clearTimeout(state.typingTimer);
        state.typingTimer = setTimeout(function () { sendTyping(false); }, TYPING_IDLE_MS);
      } else {
        clearTimeout(state.typingTimer);
        sendTyping(false);
      }
    });

    muteBtn.addEventListener('click', function () {
      if (!state.localStream) return;
      state.micOn = !state.micOn;
      state.localStream.getAudioTracks().forEach(function (track) { track.enabled = state.micOn; });
      updateMediaButtons();
    });

    cameraBtn.addEventListener('click', function () {
      if (!state.localStream) return;
      state.camOn = !state.camOn;
      state.localStream.getVideoTracks().forEach(function (track) { track.enabled = state.camOn; });
      updateMediaButtons();
    });

    blurOverlay.addEventListener('click', function () {
      resetBlur();
      playRemote();
    });

    retryMediaBtn.addEventListener('click', function () {
      startSearch();
    });

    switchTextBtn.addEventListener('click', function () {
      state.mode = 'text';
      const textRadio = document.querySelector('input[name="mode"][value="text"]');
      if (textRadio) textRadio.checked = true;
      applyMode();
      startSearch();
    });

    // Release camera/mic and the peer connection when the tab closes or is backgrounded for good.
    function onLeavePage() {
      endSession();
      if (state.socket) {
        try { state.socket.disconnect(); } catch (e) { /* ignore */ }
      }
    }
    window.addEventListener('pagehide', onLeavePage);
    window.addEventListener('beforeunload', onLeavePage);

    /* ------------------------------ Boot ------------------------------ */
    setPhase('lobby');
    connectSocket();
  }
})();
