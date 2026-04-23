import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import FormData from 'form-data';
import { Telegram } from 'telegraf';

@Injectable()
export class VoiceService {
  private readonly logger = new Logger(VoiceService.name);

  constructor(private readonly config: ConfigService) {}

  /**
   * Downloads a Telegram voice note and transcribes it with Whisper (multipart upload).
   */
  async transcribeTelegramVoice(
    telegram: Telegram,
    fileId: string,
    mimeType?: string,
  ): Promise<string> {
    try {
      const fileLink = await telegram.getFileLink(fileId);
      const response = await axios.get<ArrayBuffer>(fileLink.href, {
        responseType: 'arraybuffer',
        timeout: 30_000,
      });

      const buffer = Buffer.from(response.data);
      const ext = mimeType?.includes('mpeg') ? 'mp3' : 'ogg';
      const form = new FormData();
      form.append('file', buffer, {
        filename: `voice.${ext}`,
        contentType: mimeType ?? 'application/ogg',
      });
      form.append(
        'model',
        this.config.get<string>('OPENAI_TRANSCRIBE_MODEL') ?? 'whisper-1',
      );

      const apiKey = this.config.getOrThrow<string>('OPENAI_API_KEY');
      const transcription = await axios.post<{ text?: string }>(
        'https://api.openai.com/v1/audio/transcriptions',
        form,
        {
          headers: {
            ...form.getHeaders(),
            Authorization: `Bearer ${apiKey}`,
          },
          timeout: 60_000,
          maxBodyLength: Infinity,
        },
      );

      const text = transcription.data.text?.trim() ?? '';
      if (!text) {
        this.logger.warn('Whisper returned empty text');
      }
      return text;
    } catch (error) {
      if (axios.isAxiosError(error)) {
        this.logger.error(
          `Voice API error: ${error.response?.status ?? error.code}`,
          error.response?.data,
        );
      } else {
        this.logger.error(error);
      }
      throw error;
    }
  }
}
