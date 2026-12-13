import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { TunakoModule } from '@tunako/nest';
import { DocsCards } from './cards';
import { DocsModule } from './docs.module';

@Module({
  imports: [
    TunakoModule.forRoot({
      app: 'docs',
      migrationsDir: join(__dirname, '..', 'migrations'),
      cards: DocsCards,
    }),
    DocsModule,
  ],
})
export class AppModule {}
