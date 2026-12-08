import { Global, Module } from '@nestjs/common';
import { SettingsReaderService } from './settings-reader.service';

/** Lecture des réglages d'org, globale : injectable partout sans import de module. */
@Global()
@Module({
  providers: [SettingsReaderService],
  exports: [SettingsReaderService],
})
export class SettingsModule {}
