import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Access } from './access';
import { AdminService } from './admin.service';
import { Audit } from './audit';
import { CrmClient } from './clients/crm';
import { InvoicerrClient } from './clients/invoicerr';
import { SignClient } from './clients/sign';
import { InboundConsumers } from './consumers';
import { DocsController } from './docs.controller';
import { DocumentsService } from './documents.service';
import { Drive } from './drive';
import { Engine } from './engine';
import { DocsExceptionFilter } from './filters';
import { Invoices } from './invoice.service';
import { Sessions } from './sessions';
import { Settings } from './settings';
import { Signing } from './signing.service';
import { TemplateSeed } from './templates';
import { TemplatesService } from './templates.service';
import { Urns } from './urns';
import { WopiController } from './wopi/wopi.controller';
import { Wopi } from './wopi/wopi.service';

@Module({
  controllers: [DocsController, WopiController],
  providers: [
    { provide: APP_FILTER, useClass: DocsExceptionFilter },
    Urns,
    Settings,
    Access,
    Audit,
    Drive,
    SignClient,
    Engine,
    Sessions,
    Wopi,
    CrmClient,
    InvoicerrClient,
    DocumentsService,
    Signing,
    Invoices,
    TemplatesService,
    TemplateSeed,
    AdminService,
    InboundConsumers,
  ],
  exports: [Access, Settings, Drive, Engine, Sessions, Wopi, Urns, Audit, SignClient],
})
export class DocsModule {}
