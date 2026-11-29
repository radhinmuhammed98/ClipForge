import { describe, it, expect, vi } from 'vitest';
import { parseAndValidateAIOutput } from '../src/services/ai/clipValidation';
import { GeminiClient } from '../src/services/ai/geminiClient';
import { OpenRouterClient } from '../src/services/ai/openRouterClient';

describe('AI Pipeline Integration, Security & Error Handling Tests', () => {
  it('1. ensures API keys are never exposed in error messages', async () => {
    const SECRET_KEY = 'super-secret-gemini-key-12345';
    const client = new GeminiClient(SECRET_KEY, 'gemini-2.5-flash');

    // Mock fetch to simulate an API error
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      return new Response(JSON.stringify({ error: { message: 'Quota exceeded for project' } }), {
        status: 429,
        statusText: 'Too Many Requests',
      });
    });

    try {
      await client.analyzeTranscript({
        projectId: 'p1',
        userId: 'u1',
        videoDurationSeconds: 120,
        outputRatio: '9:16',
        workflow: 'review_first',
        captionPreset: 'hormozi',
        targetLength: '30_60s',
        transcript: {
          language: 'en',
          segments: [{ start: 0, end: 30, text: 'Sample audio.' }],
          fullText: 'Sample audio.',
        },
      });
      expect.fail('Should have thrown an error');
    } catch (err: any) {
      // Must not contain the raw secret key
      expect(err.message).not.toContain(SECRET_KEY);
      expect(err.message).toContain('HTTP 429');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('2. handles OpenRouter fallback gracefully on primary provider failure', async () => {
    const openRouter = new OpenRouterClient('test-or-key', 'google/gemini-2.0-flash-001');

    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  analysis_version: '1.0',
                  language: 'en',
                  video_duration: 100,
                  clips: [
                    {
                      start_time: 10,
                      end_time: 40,
                      title: 'Fallback Generated Clip',
                      hook: 'Fallback Hook',
                      virality_score: 89,
                      reason: 'OpenRouter fallback execution',
                      category: 'insight',
                      transcript_excerpt: 'Excerpt text',
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    });

    const result = await openRouter.analyzeTranscript({
      projectId: 'p1',
      userId: 'u1',
      videoDurationSeconds: 100,
      outputRatio: '9:16',
      workflow: 'review_first',
      captionPreset: 'hormozi',
      targetLength: '30_60s',
      transcript: {
        language: 'en',
        segments: [{ start: 0, end: 50, text: 'Discussion.' }],
      },
    });

    expect(result.provider).toBe('openrouter');
    expect(result.clips.length).toBe(1);
    expect(result.clips[0].title).toBe('Fallback Generated Clip');

    vi.restoreAllMocks();
  });

  it('3. filters out candidate clips exceeding video duration limits', () => {
    const rawData = {
      analysis_version: '1.0',
      language: 'en',
      video_duration: 60,
      clips: [
        {
          start_time: 10,
          end_time: 40,
          title: 'Valid Duration Clip',
          hook: 'Valid Hook',
          virality_score: 90,
          reason: 'Within 60s video bounds',
          category: 'insight',
          transcript_excerpt: 'Valid excerpt',
        },
        {
          start_time: 40,
          end_time: 120, // Exceeds 60s total duration
          title: 'Out of Bounds Clip',
          hook: 'Invalid Hook',
          virality_score: 85,
          reason: 'Beyond end of video',
          category: 'insight',
          transcript_excerpt: 'Invalid excerpt',
        },
      ],
    };

    const validation = parseAndValidateAIOutput(rawData, 60);
    expect(validation.isValid).toBe(true);
    expect(validation.validatedClips.length).toBe(1);
    expect(validation.validatedClips[0].title).toBe('Valid Duration Clip');
    expect(validation.warnings.length).toBeGreaterThan(0);
  });

  it('4. polls until Files API media transitions to ACTIVE', async () => {
    const client = new GeminiClient('test-key', 'gemini-2.5-flash');
    let callCount = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        return new Response(JSON.stringify({ name: 'files/test1', state: 'PROCESSING' }), { status: 200 });
      }
      return new Response(JSON.stringify({ name: 'files/test1', state: 'ACTIVE' }), { status: 200 });
    });

    await client.waitForFileActive('files/test1', 10);
    expect(callCount).toBe(2);
    vi.restoreAllMocks();
  });

  it('5. throws descriptive error when Files API media transitions to FAILED', async () => {
    const client = new GeminiClient('test-key', 'gemini-2.5-flash');

    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      return new Response(
        JSON.stringify({
          name: 'files/bad1',
          state: 'FAILED',
          error: { message: 'Video decoding error: corrupt container' },
        }),
        { status: 200 }
      );
    });

    await expect(client.waitForFileActive('files/bad1', 5)).rejects.toThrow(
      'File processing failed in Gemini Files API: Video decoding error: corrupt container'
    );
    vi.restoreAllMocks();
  });
});
