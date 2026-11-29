/**
 * useVoiceAssistant.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Unified Voice Input (Speech-to-Text) & Natural Voice Output (Text-to-Speech)
 * for Labour Edu AI Assistants across Desktop, Tablet, Android & iOS browsers.
 *
 * Key Reliability Guarantees:
 *  - Never opens a competing `getUserMedia` mic stream during SpeechRecognition
 *    (prevents `audio-capture` crashes on Android Chrome & iOS Safari).
 *  - Automatic locale fallback (`en-GH` -> `en-GB` -> `en-US`) if a device lacks
 *    the Ghanaian English speech pack.
 *  - Deduplicated live interim + final transcript streaming safe for mobile WebViews.
 *  - Markdown-aware Text-to-Speech cleanup so headings, tables, links, and symbols
 *    are spoken naturally.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { useState, useRef, useEffect, useCallback } from 'react';

const SPEECH_LOCALES = ['en-GH', 'en-GB', 'en-US'];

/**
 * Convert formatted Markdown AI response into natural spoken prose
 */
export function stripMarkdownForSpeech(markdownText) {
  if (!markdownText) return '';

  const lines = String(markdownText).split('\n');
  const spokenLines = [];
  let tableRowCount = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Summarize markdown tables gracefully instead of reading raw pipe characters
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      if (/^\|[\s\-:|]+\|$/.test(trimmed)) continue; // separator row
      tableRowCount++;
      if (tableRowCount <= 4) {
        const cells = trimmed
          .split('|')
          .map(c => c.trim())
          .filter(Boolean);
        if (tableRowCount > 1 && cells.length > 0) {
          spokenLines.push(cells.join(', '));
        }
      }
      continue;
    }

    const cleaned = trimmed
      .replace(/^#{1,6}\s+/, '')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/_([^_]+)_/g, '$1')
      .replace(/^[-•*]\s+/, '')
      .replace(/GH₵/gi, 'Ghana Cedis ')
      // Strip decorative symbols/emojis that TTS engines read weirdly
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (cleaned) {
      spokenLines.push(cleaned);
    }
  }

  if (tableRowCount > 4) {
    spokenLines.push(`Plus ${tableRowCount - 4} more rows shown on screen.`);
  }

  // Cap spoken output to keep voice replies crisp and conversational
  return spokenLines.join('. ').replace(/\.\s*\./g, '.').slice(0, 900);
}

export function useVoiceAssistant({
  storagePrefix = 'ai_copilot',
  onFinalTranscript,
  onAutoSubmit
} = {}) {
  const SpeechRecognitionAPI =
    typeof window !== 'undefined'
      ? window.SpeechRecognition || window.webkitSpeechRecognition || null
      : null;

  const speechSynthesisSupported =
    typeof window !== 'undefined' && 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window;

  const [isListening, setIsListening] = useState(false);
  const [isSoundDetected, setIsSoundDetected] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [voiceError, setVoiceError] = useState('');
  const [speakingMessageId, setSpeakingMessageId] = useState(null);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [autoSpeak, setAutoSpeak] = useState(() => {
    try {
      return localStorage.getItem(`${storagePrefix}_auto_speak`) === 'true';
    } catch {
      return false;
    }
  });

  const recognitionRef = useRef(null);
  const localeIndexRef = useRef(0);
  const modeRef = useRef('dictate'); // 'dictate' | 'converse'
  const accumulatedFinalRef = useRef('');
  const latestInterimRef = useRef('');
  const manualCancelRef = useRef(false);
  const onFinalTranscriptRef = useRef(onFinalTranscript);
  const onAutoSubmitRef = useRef(onAutoSubmit);

  useEffect(() => {
    onFinalTranscriptRef.current = onFinalTranscript;
    onAutoSubmitRef.current = onAutoSubmit;
  }, [onFinalTranscript, onAutoSubmit]);

  const stopSpeaking = useCallback(() => {
    if (!speechSynthesisSupported) return;
    try {
      window.speechSynthesis.cancel();
    } catch (_) {}
    setIsSpeaking(false);
    setSpeakingMessageId(null);
  }, [speechSynthesisSupported]);

  const selectPreferredVoice = useCallback(() => {
    if (!speechSynthesisSupported) return null;
    const voices = window.speechSynthesis.getVoices() || [];
    if (!voices.length) return null;

    return (
      voices.find(v => /en[-_](GH|NG)/i.test(v.lang)) ||
      voices.find(v => /Natural|Online|Neural|Google UK English|Microsoft Sonia|Microsoft Libby|Samantha/i.test(v.name) && /^en/i.test(v.lang)) ||
      voices.find(v => /^en[-_](GB|US|AU|ZA)/i.test(v.lang)) ||
      voices.find(v => /^en/i.test(v.lang)) ||
      null
    );
  }, [speechSynthesisSupported]);

  // Pre-warm browser voices list on mount
  useEffect(() => {
    if (!speechSynthesisSupported) return;
    try {
      window.speechSynthesis.getVoices();
      const handleVoicesChanged = () => window.speechSynthesis.getVoices();
      window.speechSynthesis.addEventListener?.('voiceschanged', handleVoicesChanged);
      return () => {
        window.speechSynthesis.removeEventListener?.('voiceschanged', handleVoicesChanged);
      };
    } catch (_) {}
  }, [speechSynthesisSupported]);

  const speakText = useCallback((text, messageId = 'live') => {
    if (!speechSynthesisSupported) return;

    // Toggle off if clicking the same message currently speaking
    if (isSpeaking && speakingMessageId === messageId) {
      stopSpeaking();
      return;
    }

    const cleanSpeech = stripMarkdownForSpeech(text);
    if (!cleanSpeech) return;

    try {
      window.speechSynthesis.cancel();
      const utterance = new window.SpeechSynthesisUtterance(cleanSpeech);
      const preferredVoice = selectPreferredVoice();
      if (preferredVoice) {
        utterance.voice = preferredVoice;
        utterance.lang = preferredVoice.lang;
      } else {
        utterance.lang = 'en-GB';
      }
      utterance.rate = 1.0;
      utterance.pitch = 1.0;

      utterance.onstart = () => {
        setIsSpeaking(true);
        setSpeakingMessageId(messageId);
      };
      utterance.onend = () => {
        setIsSpeaking(false);
        setSpeakingMessageId(null);
      };
      utterance.onerror = () => {
        setIsSpeaking(false);
        setSpeakingMessageId(null);
      };

      setIsSpeaking(true);
      setSpeakingMessageId(messageId);
      window.speechSynthesis.speak(utterance);
    } catch (_) {
      setIsSpeaking(false);
      setSpeakingMessageId(null);
    }
  }, [speechSynthesisSupported, isSpeaking, speakingMessageId, stopSpeaking, selectPreferredVoice]);

  const toggleAutoSpeak = useCallback(() => {
    setAutoSpeak(prev => {
      const next = !prev;
      try {
        localStorage.setItem(`${storagePrefix}_auto_speak`, String(next));
      } catch (_) {}
      if (!next) {
        stopSpeaking();
      }
      return next;
    });
  }, [storagePrefix, stopSpeaking]);

  const stopListening = useCallback((cancel = false) => {
    manualCancelRef.current = cancel;
    if (recognitionRef.current) {
      try {
        if (cancel) {
          recognitionRef.current.abort();
        } else {
          recognitionRef.current.stop();
        }
      } catch (_) {}
    }
    setIsListening(false);
    setIsSoundDetected(false);
    if (cancel) {
      accumulatedFinalRef.current = '';
      latestInterimRef.current = '';
      setInterimTranscript('');
    }
  }, []);

  const startListening = useCallback((mode = 'dictate', retryLocaleIdx = null) => {
    if (!SpeechRecognitionAPI) {
      setVoiceError('Voice input is not supported in this browser. Try Chrome, Edge, or Safari.');
      return false;
    }

    // Stop any active TTS playback before opening microphone
    stopSpeaking();

    if (recognitionRef.current) {
      try {
        recognitionRef.current.abort();
      } catch (_) {}
    }

    modeRef.current = mode;
    manualCancelRef.current = false;
    accumulatedFinalRef.current = '';
    latestInterimRef.current = '';
    setInterimTranscript('');
    setVoiceError('');

    const locIdx = retryLocaleIdx !== null ? retryLocaleIdx : localeIndexRef.current;

    try {
      const recognition = new SpeechRecognitionAPI();
      recognition.lang = SPEECH_LOCALES[locIdx] || 'en-US';
      recognition.continuous = false;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;

      recognition.onstart = () => {
        setIsListening(true);
        setVoiceError('');
      };

      recognition.onsoundstart = () => setIsSoundDetected(true);
      recognition.onspeechstart = () => setIsSoundDetected(true);
      recognition.onspeechend = () => setIsSoundDetected(false);
      recognition.onsoundend = () => setIsSoundDetected(false);

      recognition.onresult = (event) => {
        let finalChunk = '';
        let interimChunk = '';

        for (let i = 0; i < event.results.length; i++) {
          const res = event.results[i];
          const text = res?.[0]?.transcript || '';
          if (res.isFinal) {
            finalChunk += (finalChunk ? ' ' : '') + text.trim();
          } else {
            interimChunk += (interimChunk ? ' ' : '') + text.trim();
          }
        }

        if (finalChunk) {
          accumulatedFinalRef.current = finalChunk.trim();
        }
        latestInterimRef.current = interimChunk.trim();

        const combinedPreview = [accumulatedFinalRef.current, latestInterimRef.current]
          .filter(Boolean)
          .join(' ')
          .trim();

        setInterimTranscript(combinedPreview);
        setIsSoundDetected(Boolean(interimChunk));
      };

      recognition.onerror = (event) => {
        const code = event?.error || '';
        setIsSoundDetected(false);

        if (code === 'aborted') {
          setIsListening(false);
          return;
        }

        // Fallback to next English locale if current locale isn't installed on device
        if (code === 'language-not-supported' && locIdx + 1 < SPEECH_LOCALES.length) {
          localeIndexRef.current = locIdx + 1;
          startListening(mode, locIdx + 1);
          return;
        }

        setIsListening(false);
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          setVoiceError('Microphone access is blocked. Please allow microphone permission in your browser settings.');
        } else if (code === 'no-speech') {
          setVoiceError('No speech heard. Tap the microphone and speak clearly.');
        } else if (code === 'network') {
          setVoiceError('Voice recognition requires a brief network connection.');
        } else if (code === 'audio-capture') {
          setVoiceError('No microphone found or another app is using the microphone.');
        } else {
          setVoiceError('Could not capture voice clearly. Please try again.');
        }
      };

      recognition.onend = () => {
        setIsListening(false);
        setIsSoundDetected(false);

        if (manualCancelRef.current) {
          manualCancelRef.current = false;
          setInterimTranscript('');
          return;
        }

        const finalSpoken = (accumulatedFinalRef.current || latestInterimRef.current || '').trim();
        setInterimTranscript('');
        accumulatedFinalRef.current = '';
        latestInterimRef.current = '';

        if (finalSpoken) {
          if (modeRef.current === 'converse' && onAutoSubmitRef.current) {
            onAutoSubmitRef.current(finalSpoken);
          } else if (onFinalTranscriptRef.current) {
            onFinalTranscriptRef.current(finalSpoken);
          }
        }
      };

      recognitionRef.current = recognition;
      recognition.start();
      return true;
    } catch (_) {
      setIsListening(false);
      setVoiceError('Unable to start microphone right now.');
      return false;
    }
  }, [SpeechRecognitionAPI, stopSpeaking]);

  const toggleDictation = useCallback(() => {
    if (isListening) {
      stopListening(false);
    } else {
      startListening('dictate');
    }
  }, [isListening, stopListening, startListening]);

  // Clean up mic & speech synthesis on unmount
  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch (_) {}
      }
      if (speechSynthesisSupported) {
        try {
          window.speechSynthesis.cancel();
        } catch (_) {}
      }
    };
  }, [speechSynthesisSupported]);

  return {
    voiceInputSupported: Boolean(SpeechRecognitionAPI),
    voiceOutputSupported: speechSynthesisSupported,
    isListening,
    isSoundDetected,
    interimTranscript,
    voiceError,
    setVoiceError,
    isSpeaking,
    speakingMessageId,
    autoSpeak,
    toggleAutoSpeak,
    startListening,
    stopListening,
    toggleDictation,
    speakText,
    stopSpeaking
  };
}

export default useVoiceAssistant;
