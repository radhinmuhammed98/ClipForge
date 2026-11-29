import { AIAnalysisRequest, AIAnalysisResult } from './aiTypes';
import { parseAndValidateAIOutput } from './clipValidation';

export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
export const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

export class GeminiClient {
  private apiKey: string;
  private model: string;

  constructor(apiKey: string, model: string = DEFAULT_GEMINI_MODEL) {
    if (!apiKey) {
      throw new Error('GeminiClient requires a non-empty GEMINI_API_KEY.');
    }
    this.apiKey = apiKey;
    this.model = model;
  }

  /**
   * System prompt instructing Gemini to analyze the transcript and discover viral short-form clips.
   */
  public static getSystemInstructions(request: AIAnalysisRequest): string {
    return `You are ClipForge AI, the lead short-form video intelligence engine for OpusClip-grade viral discovery.
Your mission is to analyze the provided video transcript and timestamps to discover high-retention, engaging short clips formatted for 9:16 vertical video (TikTok, YouTube Shorts, Instagram Reels).

CRITICAL MOMENT SELECTION CRITERIA:
1. Irresistible Hook (First 3 Seconds): Every clip MUST start on a compelling sentence: a surprising statement, controversial thesis, emotional disclosure, counter-intuitive insight, or gripping question.
2. Natural Speech Boundaries: NEVER cut in the middle of a sentence, word, or clause. The clip must start cleanly at the beginning of a phrase and conclude when the thought reaches a natural resolution.
3. Self-Contained Narrative Arc: The clip must make complete sense on its own. A viewer scrolling on their phone must understand the premise, explanation, and takeaway without having watched the full video.
4. Target Length: Target clip duration is ${request.targetLength} (min 15s, max 75s). Avoid clips shorter than 15s or longer than 85s.
5. Virality Score (0–100): Estimate engagement honestly based on hook strength, pacing, emotional resonance, and shareability.
6. Categories: Assign one of ['educational', 'storytelling', 'contrarian', 'humour', 'insight', 'actionable'].
7. Aspect Ratio Awareness: Selected moments must fit a ${request.outputRatio} vertical format focusing on the main speaker.

Return strictly valid JSON matching the requested schema.`;
  }

  /**
   * Generates structured AI moment detection from an existing normalized transcript.
   */
  public async analyzeTranscript(
    request: AIAnalysisRequest
  ): Promise<AIAnalysisResult> {
    const transcriptText = request.transcript?.segments
      .map((s) => `[${s.start.toFixed(1)}s - ${s.end.toFixed(1)}s] ${s.speaker ? s.speaker + ': ' : ''}${s.text}`)
      .join('\n');

    if (!transcriptText || transcriptText.trim().length === 0) {
      throw new Error('Cannot analyze empty transcript.');
    }

    const systemPrompt = GeminiClient.getSystemInstructions(request);
    const userPrompt = `VIDEO METADATA:
- Total Duration: ${request.videoDurationSeconds} seconds
- Target Aspect Ratio: ${request.outputRatio}
- Target Clip Length: ${request.targetLength}
- Preferred Caption Style: ${request.captionPreset}
- Spoken Language: ${request.language || 'English'}

TIMESTAMPED TRANSCRIPT:
${transcriptText}

Discover the top 3 to 7 best moments and return structured JSON following the required schema.`;

    const requestBody = {
      contents: [
        {
          role: 'user',
          parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }],
        },
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            analysis_version: { type: 'STRING' },
            language: { type: 'STRING' },
            video_duration: { type: 'NUMBER' },
            clips: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  start_time: { type: 'NUMBER', description: 'Start timestamp in seconds' },
                  end_time: { type: 'NUMBER', description: 'End timestamp in seconds' },
                  title: { type: 'STRING', description: 'Engaging, punchy title under 60 characters' },
                  hook: { type: 'STRING', description: 'The opening line or hook statement' },
                  virality_score: { type: 'INTEGER', description: 'Heuristic retention score from 0 to 100' },
                  reason: { type: 'STRING', description: 'Explanation of viral engagement' },
                  category: {
                    type: 'STRING',
                    description: 'educational, storytelling, contrarian, humour, insight, actionable',
                  },
                  transcript_excerpt: { type: 'STRING', description: 'Exact spoken quote in this segment' },
                },
                required: [
                  'start_time',
                  'end_time',
                  'title',
                  'hook',
                  'virality_score',
                  'reason',
                  'category',
                  'transcript_excerpt',
                ],
              },
            },
          },
          required: ['analysis_version', 'language', 'video_duration', 'clips'],
        },
      },
    };

    const endpointUrl = `${GEMINI_API_BASE_URL}/models/${this.model}:generateContent?key=${this.apiKey}`;

    const response = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Gemini API error (HTTP ${response.status}): ${errText}`);
    }

    const data = await response.json();
    const candidateText = data.candidates?.[0]?.content?.parts?.[0]?.text;

    if (!candidateText) {
      throw new Error('Gemini API returned an empty or missing candidate response.');
    }

    const validation = parseAndValidateAIOutput(
      candidateText,
      request.videoDurationSeconds,
      request.targetLength
    );

    if (!validation.isValid) {
      throw new Error(`AI response validation failed: ${validation.errors.join('; ')}`);
    }

    return {
      analysis_version: '1.0',
      language: request.language || 'en',
      video_duration: request.videoDurationSeconds,
      clips: validation.validatedClips,
      model_used: this.model,
      provider: 'gemini',
      tokens_used: data.usageMetadata?.totalTokenCount,
    };
  }

  /**
   * Files API: Upload media to Gemini for direct multimodal reasoning.
   * Uploaded files reside temporarily on Google servers for up to 48 hours.
   */
  public async uploadMediaToFilesApi(
    fileBytes: Uint8Array | ArrayBuffer,
    mimeType: string,
    displayName: string
  ): Promise<{ fileUri: string; name: string }> {
    const uploadUrl = `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${this.apiKey}`;

    // 1. Resumable upload initialization
    const initResponse = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': fileBytes.byteLength.toString(),
        'X-Goog-Upload-Header-Content-Type': mimeType,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        file: { display_name: displayName },
      }),
    });

    if (!initResponse.ok) {
      const errText = await initResponse.text();
      throw new Error(`Files API upload initialization failed (HTTP ${initResponse.status}): ${errText}`);
    }

    const resumableUrl = initResponse.headers.get('X-Goog-Upload-URL');
    if (!resumableUrl) {
      throw new Error('Files API did not return resumable upload URL header.');
    }

    // 2. Upload the actual bytes
    const uploadResponse = await fetch(resumableUrl, {
      method: 'POST',
      headers: {
        'Content-Length': fileBytes.byteLength.toString(),
        'X-Goog-Upload-Offset': '0',
        'X-Goog-Upload-Command': 'upload, finalize',
      },
      body: fileBytes as BodyInit,
    });

    if (!uploadResponse.ok) {
      const errText = await uploadResponse.text();
      throw new Error(`Files API binary upload failed (HTTP ${uploadResponse.status}): ${errText}`);
    }

    const fileData = await uploadResponse.json();
    return {
      fileUri: fileData.file.uri,
      name: fileData.file.name,
    };
  }

  /**
   * Files API: Poll until uploaded video/audio transitions from PROCESSING to ACTIVE.
   */
  public async waitForFileActive(fileName: string, maxWaitSeconds: number = 120): Promise<void> {
    const checkUrl = `${GEMINI_API_BASE_URL}/${fileName}?key=${this.apiKey}`;
    const startTime = Date.now();

    while (Date.now() - startTime < maxWaitSeconds * 1000) {
      const res = await fetch(checkUrl);
      if (!res.ok) {
        throw new Error(`Failed to check file status for ${fileName} (HTTP ${res.status})`);
      }
      const data = await res.json();
      const state = data.state;
      if (state === 'ACTIVE') {
        return;
      }
      if (state === 'FAILED') {
        throw new Error(`File processing failed in Gemini Files API: ${data.error?.message || 'Unknown processing error'}`);
      }
      // Poll interval: 3 seconds
      await new Promise((r) => setTimeout(r, 3000));
    }
    throw new Error(`Timeout waiting for file ${fileName} to process in Gemini Files API after ${maxWaitSeconds}s.`);
  }

  /**
   * Files API: Delete temporary file after inference to enforce data minimization.
   */
  public async deleteFile(fileName: string): Promise<void> {
    try {
      const deleteUrl = `${GEMINI_API_BASE_URL}/${fileName}?key=${this.apiKey}`;
      await fetch(deleteUrl, { method: 'DELETE' });
    } catch (err) {
      console.warn(`[GeminiClient] Could not delete temporary file ${fileName}:`, err);
    }
  }
}
