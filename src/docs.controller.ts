import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { AdminService } from './admin.service';
import { Me } from './caller';
import { type Caller, DocumentsService } from './documents.service';
import { Engine } from './engine';
import { Invoices } from './invoice.service';
import { UNSUPPORTED } from './office/compat';
import { Sessions } from './sessions';
import { Signing } from './signing.service';
import { TemplatesService } from './templates.service';
import { asBody } from './util';

/** Controllers only declare routes and delegate: the rules live in the services. */
@Controller()
export class DocsController {
  constructor(
    private readonly docs: DocumentsService,
    private readonly sessions: Sessions,
    private readonly signing: Signing,
    private readonly invoices: Invoices,
    private readonly templates: TemplatesService,
    private readonly admin: AdminService,
    private readonly engine: Engine,
  ) {}

  @Get('config')
  config(@Me() u: Caller) {
    return this.docs.config(u);
  }

  // ---- documents ----

  @Get('documents')
  list(@Me() u: Caller, @Query() q: Record<string, string>) {
    return this.docs.list(u, q);
  }

  @Post('documents')
  create(@Me() u: Caller, @Body() b: unknown) {
    return this.docs.create(u, asBody(b));
  }

  @Get('documents/:fileId')
  get(@Me() u: Caller, @Param('fileId') id: string) {
    return this.docs.get(u, id);
  }

  @Post('documents/:fileId/sessions')
  openSession(@Me() u: Caller, @Param('fileId') id: string, @Body() b: unknown) {
    const body = b && typeof b === 'object' ? (b as Record<string, never>) : {};
    return this.sessions.open(u, u.bearer, id, body);
  }

  @Get('documents/:fileId/editors')
  async editors(@Me() u: Caller, @Param('fileId') id: string) {
    await this.docs.requireLevel(u, id);
    const items = await this.sessions.editorsOf(id);
    return {
      items,
      editorsInUse: items.filter((e) => e.access === 'edit').length,
      cap: (await this.admin.getSettingsRaw()).maxEditors,
    };
  }

  @Get('documents/:fileId/comments')
  comments(
    @Me() u: Caller,
    @Param('fileId') id: string,
    @Query('state') state?: string,
    @Query('version') version?: string,
  ) {
    return this.docs.comments(u, id, state, version);
  }

  @Post('documents/:fileId/mentions')
  @HttpCode(200)
  mentions(@Me() u: Caller, @Param('fileId') id: string, @Body() b: unknown) {
    return this.docs.mentions(u, id, asBody(b));
  }

  @Get('documents/:fileId/compatibility')
  compatibility(@Me() u: Caller, @Param('fileId') id: string, @Query('version') version?: string) {
    return this.docs.compatibility(u, id, version);
  }

  @Post('documents/:fileId/exports')
  export(@Me() u: Caller, @Param('fileId') id: string, @Body() b: unknown) {
    return this.docs.export(u, id, asBody(b));
  }

  @Get('documents/:fileId/rendition')
  async rendition(
    @Me() u: Caller,
    @Param('fileId') id: string,
    @Query() q: Record<string, string>,
    @Headers('if-none-match') inm: string | undefined,
    @Res() res: Response,
  ) {
    const r = await this.docs.rendition(u, id, q);
    res.setHeader('ETag', r.etag);
    if (r.pages) res.setHeader('X-Page-Count', String(r.pages));
    if (inm === r.etag) return void res.status(304).end();
    res.setHeader('Content-Type', r.contentType);
    res.end(r.bytes);
  }

  @Get('documents/:fileId/signature-preview')
  signaturePreview(@Me() u: Caller, @Param('fileId') id: string) {
    return this.signing.preview(u, id);
  }

  @Post('documents/:fileId/signature-requests')
  sendForSignature(@Me() u: Caller, @Param('fileId') id: string, @Body() b: unknown) {
    return this.signing.send(u, id, b && typeof b === 'object' ? asBody(b) : {});
  }

  @Post('documents/:fileId/invoice-drafts')
  invoiceDraft(@Me() u: Caller, @Param('fileId') id: string, @Body() b: unknown) {
    return this.invoices.draft(u, id, b && typeof b === 'object' ? asBody(b) : {});
  }

  @Post('documents/:fileId/rows')
  @HttpCode(200)
  rows(@Me() u: Caller, @Param('fileId') id: string, @Body() b: unknown) {
    return this.docs.appendRows(u, id, asBody(b));
  }

  @Get('unsupported-elements')
  async unsupported() {
    return {
      engineVersion: (await this.engine.health()).version ?? 'unknown',
      updatedOn: '2026-12-12',
      items: UNSUPPORTED,
    };
  }

  // ---- sessions ----

  @Post('sessions/:id/refresh')
  @HttpCode(200)
  refresh(@Me() u: Caller, @Param('id') id: string) {
    return this.sessions.refresh(u.id, id);
  }

  @Delete('sessions/:id')
  @HttpCode(204)
  async close(@Me() u: Caller, @Param('id') id: string) {
    await this.sessions.close(u.id, id);
  }

  // ---- templates ----

  @Get('templates')
  gallery(@Query() q: Record<string, string>) {
    return this.templates.gallery(q);
  }

  @Get('templates/:id')
  template(@Param('id') id: string) {
    return this.templates.get(id);
  }

  @Post('templates/:id/merge-preview')
  @HttpCode(200)
  mergePreview(@Me() u: Caller, @Param('id') id: string, @Body() b: unknown) {
    return this.templates.previewMerge(u, id, asBody(b));
  }

  @Get('merge-fields')
  mergeFields(@Query('source') source?: string) {
    return this.templates.mergeFields(source);
  }

  @Get('template-categories')
  categories() {
    return this.templates.categories();
  }

  // ---- admin ----

  @Get('admin/settings')
  getSettings(@Me() u: Caller) {
    return this.admin.getSettings(u);
  }

  @Put('admin/settings')
  putSettings(@Me() u: Caller, @Body() b: unknown) {
    return this.admin.putSettings(u, b);
  }

  @Get('admin/engine')
  getEngine(@Me() u: Caller) {
    return this.admin.getEngine(u);
  }

  @Put('admin/engine')
  putEngine(@Me() u: Caller, @Body() b: unknown) {
    return this.admin.putEngine(u, b);
  }

  @Post('admin/engine/test')
  @HttpCode(200)
  testEngine(@Me() u: Caller) {
    return this.admin.testEngine(u);
  }

  @Post('admin/templates')
  createTemplate(@Me() u: Caller, @Body() b: unknown) {
    return this.templates.createTemplate(u, b);
  }

  @Patch('admin/templates/:id')
  updateTemplate(@Me() u: Caller, @Param('id') id: string, @Body() b: unknown) {
    return this.templates.updateTemplate(u, id, b);
  }

  @Delete('admin/templates/:id')
  @HttpCode(204)
  async deleteTemplate(@Me() u: Caller, @Param('id') id: string) {
    await this.templates.deleteTemplate(u, id);
  }

  @Post('admin/template-categories')
  createCategory(@Me() u: Caller, @Body() b: unknown) {
    return this.templates.createCategory(u, b);
  }

  @Patch('admin/template-categories/:id')
  updateCategory(@Me() u: Caller, @Param('id') id: string, @Body() b: unknown) {
    return this.templates.updateCategory(u, id, b);
  }

  @Delete('admin/template-categories/:id')
  @HttpCode(204)
  async deleteCategory(@Me() u: Caller, @Param('id') id: string) {
    await this.templates.deleteCategory(u, id);
  }

  @Get('admin/fonts')
  fonts(@Me() u: Caller) {
    return this.admin.fonts(u);
  }

  @Post('admin/fonts')
  addFont(@Me() u: Caller, @Body() b: unknown) {
    return this.admin.addFont(u, b);
  }

  @Delete('admin/fonts/:id')
  @HttpCode(204)
  async removeFont(@Me() u: Caller, @Param('id') id: string) {
    await this.admin.removeFont(u, id);
  }

  @Get('admin/compatibility-report')
  async report(
    @Me() u: Caller,
    @Query() q: Record<string, string>,
    @Headers('accept') accept: string | undefined,
    @Res() res: Response,
  ) {
    const csv = (accept ?? '').includes('text/csv');
    const out = await this.admin.compatibilityReport(u, q, csv);
    if (csv) {
      res.setHeader('Content-Type', 'text/csv');
      res.send(out);
    } else res.json(out);
  }

  @Get('admin/export')
  exportAll(@Me() u: Caller) {
    return this.admin.exportAll(u);
  }

  @Get('admin/audit')
  audit(@Me() u: Caller, @Query() q: Record<string, string>) {
    return this.admin.auditLog(u, q);
  }

  @Get('admin/connectors/invoicerr')
  getConnector(@Me() u: Caller) {
    return this.admin.getConnector(u);
  }

  @Put('admin/connectors/invoicerr')
  putConnector(@Me() u: Caller, @Body() b: unknown) {
    return this.admin.putConnector(u, b);
  }

  @Post('admin/connectors/invoicerr/test')
  @HttpCode(200)
  testConnector(@Me() u: Caller) {
    return this.admin.testConnector(u);
  }
}
