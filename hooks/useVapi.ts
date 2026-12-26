'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { useAuth } from '@clerk/nextjs';

import { IBook, Messages } from '@/types';
import { startVoiceSession, endVoiceSession } from '@/lib/actions/session.actions';
import { useSubscription } from './useSubscription';

export type CallStatus = 'idle' | 'connecting' | 'starting' | 'listening' | 'thinking' | 'speaking';

export function useVapi(book: IBook) {
    const { userId } = useAuth();
    const { limits } = useSubscription();

    const [status, setStatus] = useState<CallStatus>('idle');
    const [messages, setMessages] = useState<Messages[]>([]);
    const [currentMessage, setCurrentMessage] = useState('');
    const [currentUserMessage, setCurrentUserMessage] = useState('');
    const [duration, setDuration] = useState(0);
    const [limitError, setLimitError] = useState<string | null>(null);
    const [isBillingError, setIsBillingError] = useState(false);

    const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const sessionIdRef = useRef<string | null>(null);
    const recRef = useRef<any>(null);
    const callRef = useRef(0); // changes on every start/stop, so old callbacks are ignored
    const historyRef = useRef<Messages[]>([]);
    const durationRef = useRef(0);
    const audioCtxRef = useRef<AudioContext | null>(null);
    const sourceRef = useRef<AudioBufferSourceNode | null>(null);

    const maxDurationSeconds = (limits?.maxDurationPerSession || 15) * 60;

    const addMessage = useCallback((role: string, content: string) => {
        historyRef.current = [...historyRef.current, { role, content }];
        setMessages(historyRef.current);
    }, []);

    const stop = useCallback(() => {
        callRef.current++;
        recRef.current?.abort();
        window.speechSynthesis?.cancel();
        sourceRef.current?.stop();
        sourceRef.current = null;
        if (timerRef.current) clearInterval(timerRef.current);
        if (sessionIdRef.current) {
            endVoiceSession(sessionIdRef.current, durationRef.current).catch(console.error);
            sessionIdRef.current = null;
        }
        setStatus('idle');
        setCurrentMessage('');
        setCurrentUserMessage('');
    }, []);

    useEffect(() => stop, [stop]);

    const speak = useCallback(async (text: string, call: number, next: () => void) => {
        if (call !== callRef.current) return;
        const done = () => {
            if (call === callRef.current) next();
        };
        setStatus('thinking');
        try {
            const res = await fetch('/api/tts', {
                method: 'POST',
                body: JSON.stringify({ bookId: book._id, text }),
            });
            if (!res.ok) throw new Error(`TTS failed: ${res.status}`);
            const ctx = audioCtxRef.current!;
            const buffer = await ctx.decodeAudioData(await res.arrayBuffer());
            if (call !== callRef.current) return;
            const source = ctx.createBufferSource();
            source.buffer = buffer;
            source.connect(ctx.destination);
            source.onended = done;
            sourceRef.current = source;
            setStatus('speaking');
            addMessage('assistant', text);
            source.start();
        } catch (err) {
            // Fall back to the browser's voice, e.g. when the Gemini quota runs out
            console.error(err);
            if (call !== callRef.current) return;
            setStatus('speaking');
            addMessage('assistant', text);
            const utterance = new SpeechSynthesisUtterance(text);
            utterance.onend = utterance.onerror = done;
            window.speechSynthesis.speak(utterance);
        }
    }, [addMessage, book._id]);

    const listen = useCallback((call: number, silentRounds = 0) => {
        if (call !== callRef.current) return;
        const w = window as any;
        const rec = new (w.SpeechRecognition || w.webkitSpeechRecognition)();
        recRef.current = rec;
        rec.lang = 'en-US';
        rec.interimResults = true;
        let question = '';
        let failed = false;

        rec.onresult = (e: any) => {
            const text = Array.from(e.results as ArrayLike<any>).map((r) => r[0].transcript).join('');
            setCurrentUserMessage(text);
            if (e.results[e.results.length - 1].isFinal) question = text;
        };

        rec.onerror = (e: any) => {
            if (e.error === 'no-speech' || e.error === 'aborted') return;
            failed = true;
            stop();
            setLimitError(e.error === 'not-allowed'
                ? 'Please allow microphone access.'
                : 'Voice recognition failed. Please try again.');
        };

        rec.onend = async () => {
            if (failed || call !== callRef.current) return;
            if (!question) {
                if (silentRounds >= 3) return stop();
                return listen(call, silentRounds + 1);
            }
            const history = historyRef.current;
            addMessage('user', question);
            setCurrentUserMessage('');
            setStatus('thinking');

            let answer = '';
            try {
                const res = await fetch('/api/chat', {
                    method: 'POST',
                    body: JSON.stringify({ bookId: book._id, question, history }),
                });
                const data = await res.json();
                answer = data.answer || data.error;
            } catch (err) {
                console.error(err);
            }
            speak(answer || 'Sorry, something went wrong. Please ask again.', call, () => {
                setStatus('listening');
                listen(call);
            });
        };

        setStatus('listening');
        rec.start();
    }, [addMessage, book._id, speak, stop]);

    const start = useCallback(async () => {
        if (!userId) {
            setLimitError('Please sign in to start a voice session.');
            return;
        }
        const w = window as any;
        if (!(w.SpeechRecognition || w.webkitSpeechRecognition)) {
            setLimitError('Voice is not supported in this browser. Please try Chrome.');
            return;
        }

        const call = ++callRef.current;
        setLimitError(null);
        setIsBillingError(false);
        setStatus('connecting');
        // Unlocks audio on browsers that require a user click
        audioCtxRef.current ??= new AudioContext();
        audioCtxRef.current.resume();
        window.speechSynthesis.speak(new SpeechSynthesisUtterance(''));

        try {
            const result = await startVoiceSession(userId, book._id);
            if (call !== callRef.current) return;
            if (!result.success) {
                setLimitError(result.error || 'Session limit reached. Please upgrade your plan.');
                setIsBillingError(!!result.isBillingError);
                setStatus('idle');
                return;
            }
            sessionIdRef.current = result.sessionId || null;

            const startedAt = Date.now();
            durationRef.current = 0;
            setDuration(0);
            timerRef.current = setInterval(() => {
                durationRef.current = Math.floor((Date.now() - startedAt) / 1000);
                setDuration(durationRef.current);
                if (durationRef.current >= maxDurationSeconds) {
                    stop();
                    setLimitError('Session time limit reached.');
                }
            }, 1000);

            speak(`Hey, good to meet you. Have you read ${book.title} yet, or are we starting fresh?`, call, () => listen(call));
        } catch (err) {
            console.error('Failed to start session:', err);
            stop();
            setLimitError('Failed to start voice session. Please try again.');
        }
    }, [book._id, book.title, userId, maxDurationSeconds, speak, listen, stop]);

    const clearError = useCallback(() => {
        setLimitError(null);
        setIsBillingError(false);
    }, []);

    const isActive = status !== 'idle' && status !== 'connecting';

    return {
        status, isActive, messages, currentMessage, currentUserMessage, duration,
        start, stop, limitError, isBillingError, maxDurationSeconds, clearError,
    };
}

export default useVapi;