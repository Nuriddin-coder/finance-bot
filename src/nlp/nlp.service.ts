import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Groq from 'groq-sdk';
import { IntentType, ParsedIntent } from './nlp.types';

const SYSTEM_PROMPT = `You are a finance assistant for Uzbek-speaking users.
Return ONLY valid JSON matching this shape (no markdown, no extra keys):
{
  "type": "income" | "expense" | "report" | "query" | "edit" | "delete",
  "amount": number | null,
  "category": string | null,
  "date": string | null,
  "note": string | null
}

Rules:
- "ming" in amounts means thousand (e.g. "200 ming" -> 200000).
- "mln" or "million" means 1_000_000 multiplier when paired with a number.
- Map natural language dates: "bugun" -> "today", "kecha" -> "yesterday", "shu hafta"/"bu hafta" -> "week", "shu oy" -> "month", "shu yil" -> "year" when used as a period for reports.
- For report or income/expense questions about totals, use type "report" or "query" (prefer "report" for explicit summaries). Put the finest-grained period hint in "date" when possible ("week", "month", "today", "year").
- category should be a short English slug or word when possible (e.g. logistics, salary, food). If unknown, null.
- For delete intents like "oxirgisini o'chir", type "delete" with other fields null.
- For edit intents like "summani 300 mingga o'zgartir", type "edit" with amount set and other fields null unless clearly specified.
- If the user mixes multiple intents, pick the dominant one.`;

@Injectable()
export class NlpService {
  private readonly logger = new Logger(NlpService.name);
  private readonly client: Groq;
  private readonly model: string;

  constructor(private readonly config: ConfigService) {
    this.client = new Groq({
      apiKey: this.config.getOrThrow<string>('GROQ_API_KEY'),
    });
    this.model = this.config.get<string>('GROQ_MODEL') ?? 'llama-3.3-70b-versatile';
  }

  async parse(
    userText: string,
    context?: Partial<ParsedIntent>,
  ): Promise<ParsedIntent> {
    const trimmed = userText.trim();
    const userPayload =
      context && Object.keys(context).length
        ? `Context (already known, may be nulls): ${JSON.stringify(context)}\nUser: ${trimmed}`
        : trimmed;

    const completion = await this.client.chat.completions.create({
      model: this.model,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userPayload },
      ],
    });

    const raw = completion.choices[0]?.message?.content;
    if (!raw) {
      throw new Error('Empty NLP model response');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (error) {
      this.logger.error('Failed to parse NLP JSON', error as Error);
      throw new Error('Invalid JSON from NLP model');
    }

    return this.normalizeIntent(parsed);
  }

  private normalizeIntent(data: unknown): ParsedIntent {
    if (!data || typeof data !== 'object') {
      throw new Error('NLP payload is not an object');
    }

    const obj = data as Record<string, unknown>;
    const type = obj.type as IntentType | undefined;
    const allowed: IntentType[] = [
      'income',
      'expense',
      'report',
      'query',
      'edit',
      'delete',
    ];
    if (!type || !allowed.includes(type)) {
      throw new Error('Invalid or missing intent type');
    }

    return {
      type,
      amount: this.readNumber(obj.amount),
      category: this.readString(obj.category),
      date: this.readString(obj.date),
      note: this.readString(obj.note),
    };
  }

  private readNumber(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }

  private readString(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') {
      const t = value.trim();
      return t.length ? t : null;
    }
    return null;
  }
}
