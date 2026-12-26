import { auth } from '@clerk/nextjs/server';
import { connectToDatabase } from '@/database/mongoose';
import Book from '@/database/models/book.model';
import { DEFAULT_VOICE, voiceOptions } from '@/lib/constants';

export async function POST(req: Request) {
    const { userId } = await auth();
    if (!userId) return Response.json({ error: 'Please sign in.' }, { status: 401 });

    const { bookId, text } = await req.json();
    if (typeof text !== 'string' || !text.trim() || text.length > 2000) {
        return Response.json({ error: 'Invalid text.' }, { status: 400 });
    }

    await connectToDatabase();
    const book = await Book.findOne({ _id: bookId, clerkId: userId }).lean<{ persona?: string }>();
    if (!book) return Response.json({ error: 'Book not found.' }, { status: 404 });

    const voice = voiceOptions[book.persona as keyof typeof voiceOptions] ?? voiceOptions[DEFAULT_VOICE];
    const model = process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-lite-tts';

    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY! },
        body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text }] }],
            generationConfig: {
                responseModalities: ['AUDIO'],
                speechConfig: { voiceConfig: { voice: voice.geminiVoice } },
            },
        }),
    });
    const data = await res.json();
    const audio = data.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (!res.ok || !audio) {
        console.error('Gemini TTS error:', data.error ?? data);
        return Response.json({ error: 'Speech is unavailable.' }, { status: 502 });
    }

    // Gemini 3.8 TTS returns a complete WAV file
    return new Response(Buffer.from(audio, 'base64'), { headers: { 'Content-Type': 'audio/wav' } });
}
