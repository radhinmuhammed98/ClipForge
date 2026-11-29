import { AIAnalysisRequest, AIAnalysisResult } from './aiTypes';
import { GeminiClient } from './geminiClient';
import { parseAndValidateAIOutput } from './clipValidation';

export const DEFAULT_OPENROUTER_MODEL = 'google/gemini-2.0-flash-001';
export const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/chat/completions';

export class OpenRouterClient {
  private apiKey: string;
  private model: string;

  constructor(apiKey: string, model: string = DEFAULT_OPENROUTER_MODEL) {
    if (!apiKey) {
      throw new Error('OpenRouterClient requires a valid OPENROUTER_API_KEY.');
    }
    this.apiKey = apiKey;
    this.model = model;
  }

  /**
   * Analyzes an existing transcript via OpenRouter as a fallback.
   * Note: OpenRouter fallback handles text-based moment discovery only.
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

Discover the top 3 to 7 best moments and return strictly valid JSON matching this schema:
{
  "analysis_version": "1.0",
  "language": "${request.language || 'en'}",
  "video_duration": ${request.videoDurationSeconds},
  "clips": [
    {
      "start_time": 10.5,
      "end_time": 45.0,
      "title": "Punchy Clip Title",
      "hook": "Opening hook sentence",
      "virality_score": 92,
      "reason": "Strong engagement explanation",
      "category": "insight",
      "transcript_excerpt": "Quote excerpt"
    }
  ]
}`;

    const requestBody = {
      model: this.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      response_format: { type: 'json_object' },
      temperature: 0.3,
    };

    const response = await fetch(OPENROUTER_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
        'HTTP-Referer': 'https://clipforge.app',
        'X-Title': 'ClipForge Video AI',
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`OpenRouter API error (HTTP ${response.status}): ${errText}`);
    }

    const data = await response.json();
    const rawContent = data.choices?.[0]?.message?.content;

    if (!rawContent) {
      throw new Error('OpenRouter API returned an empty completion.');
    }

    const validation = parseAndValidateAIOutput(
      rawContent,
      request.videoDurationSeconds,
      request.targetLength
    );

    if (!validation.isValid) {
      throw new Error(`AI response validation failed on OpenRouter output: ${validation.errors.join('; ')}`);
    }

    return {
      analysis_version: '1.0',
      language: request.language || 'en',
      video_duration: request.videoDurationSeconds,
      clips: validation.validatedClips,
      model_used: this.model,
      provider: 'openrouter',
      tokens_used: data.usage?.total_tokens,
    };
  }
}
