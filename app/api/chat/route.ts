import { auth } from '@clerk/nextjs/server';
import { connectToDatabase } from '@/database/mongoose';
import Book from '@/database/models/book.model';
import BookSegment from '@/database/models/book-segment.model';
import { searchBookSegments } from '@/lib/actions/book.actions';

export async function POST(req: Request) {
    const { userId } = await auth();
    if (!userId) return Response.json({ error: 'Please sign in.' }, { status: 401 });

    const { bookId, question, history = [] } = await req.json();

    await connectToDatabase();
    const book = await Book.findOne({ _id: bookId, clerkId: userId }).lean();
    if (!book) return Response.json({ error: 'Book not found.' }, { status: 404 });

    let segments: { content: string }[] = ((await searchBookSegments(bookId, question)).data ?? []) as { content: string }[];
    // Broad questions ("what is this about?") may match nothing, so use the opening pages
    if (!segments.length) {
        segments = await BookSegment.find({ bookId }).sort({ segmentIndex: 1 }).limit(5).lean();
    }

    const system = `You are discussing the book "${book.title}" by ${book.author} aloud. Answer in 2-3 short sentences, plain text, using these excerpts. If they don't cover it, say so.\n\n${segments.map((s) => s.content).join('\n---\n')}`;

    const contents = [...history.slice(-6), { role: 'user', content: question }].map(
        (m: { role: string; content: string }) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
        }),
    );

    const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${process.env.GEMINI_MODEL}:generateContent`,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY! },
            body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents }),
        },
    );
    const data = await res.json();
    if (!res.ok) {
        console.error('Gemini error:', data.error);
        return Response.json({ error: 'The AI is unavailable right now.' }, { status: 502 });
    }

    return Response.json({ answer: data.candidates?.[0]?.content?.parts?.[0]?.text ?? '' });
}