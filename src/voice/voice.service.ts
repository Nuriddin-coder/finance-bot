import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { Telegram } from 'telegraf';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import Groq from 'groq-sdk';

@Injectable()
export class VoiceService {
  private readonly logger = new Logger(VoiceService.name);
  private readonly groq: Groq;

  constructor(private readonly config: ConfigService) {
    this.groq = new Groq({
      apiKey: this.config.getOrThrow<string>('GROQ_API_KEY'),
    });
  }

  /**
   * Downloads a Telegram voice note and transcribes it with Groq API.
   */
  async transcribeTelegramVoice(
    telegram: Telegram,
    fileId: string,
    mimeType?: string,
  ): Promise<string> {
    const oggPath = path.join(os.tmpdir(), `${fileId}.ogg`);

    try {
      // 1. Download voice file
      const fileLink = await telegram.getFileLink(fileId);
      const response = await axios.get(fileLink.href, { responseType: 'stream' });
      
      const writer = fs.createWriteStream(oggPath);
      response.data.pipe(writer);
      await new Promise<void>((resolve, reject) => {
        writer.on('finish', () => resolve());
        writer.on('error', reject);
      });

      // 2. Send to Groq for transcription
      const res = await this.groq.audio.transcriptions.create({
        file: fs.createReadStream(oggPath),
        model: 'whisper-large-v3',
        language: 'uz',
        prompt: '1, 2, 3, 4, 5, 6, 7, 8, 9, 0 raqamlar bilan yozing, masalan 10000, 50000. Xarajat, daromad.',
      });

      const text = res.text?.trim() ?? '';
      this.logger.log(`Groq transcription: ${text}`);
      return text;
    } catch (error) {
      this.logger.error('Voice transcription failed', error);
      throw error;
    } finally {
      // 3. Delete temporary file
      if (fs.existsSync(oggPath)) {
        fs.unlinkSync(oggPath);
      }
    }
  }
}
