import { Controller, Get, Headers, Param, Post, Query, Req, Res } from '@nestjs/common';
import { Public } from '@tunako/nest';
import type { Request, Response } from 'express';
import { Settings } from '../settings';
import { MB } from '../util';
import { Wopi, type WopiReply } from './wopi.service';

/**
 * `/wopi/...`, outside `/api`: the engine calls these with `access_token` in the query and no bearer. The
 * bearer guard is off for the whole class; the token, the file and the right are checked by `Wopi`.
 */
@Public()
@Controller('wopi/files')
export class WopiController {
  constructor(
    private readonly wopi: Wopi,
    private readonly settings: Settings,
  ) {}

  private send(res: Response, r: WopiReply): void {
    for (const [k, v] of Object.entries(r.headers ?? {})) res.setHeader(k, v);
    res.status(r.status);
    if (r.json !== undefined) res.json(r.json);
    else if (r.body) {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.end(r.body);
    } else res.end();
  }

  /**
   * The bytes of a request the JSON parser left alone, capped at the admin's size limit. A body over the cap is
   * read to the end and dropped, so the connection stays clean for the engine's next call.
   */
  private async body(req: Request): Promise<Buffer> {
    const max = (await this.settings.admin()).maxFileSizeMb * MB;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size <= max) chunks.push(c as Buffer);
    }
    if (size > max) throw Object.assign(new Error('too large'), { tooLarge: true });
    return Buffer.concat(chunks);
  }

  @Get(':fileId')
  async checkFileInfo(
    @Param('fileId') id: string,
    @Query('access_token') token: string,
    @Res() res: Response,
  ) {
    this.send(res, await this.wopi.checkFileInfo(id, token));
  }

  @Get(':fileId/contents')
  async getFile(
    @Param('fileId') id: string,
    @Query('access_token') token: string,
    @Headers('x-wopi-itemversion') version: string | undefined,
    @Res() res: Response,
  ) {
    this.send(res, await this.wopi.getFile(id, token, version));
  }

  @Post(':fileId/contents')
  async putFile(
    @Param('fileId') id: string,
    @Query('access_token') token: string,
    @Headers('x-wopi-lock') lock: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    let body: Buffer;
    try {
      body = await this.body(req);
    } catch {
      return this.send(res, { status: 413 });
    }
    this.send(res, await this.wopi.putFile(id, token, lock, body));
  }

  @Post(':fileId')
  async operate(
    @Param('fileId') id: string,
    @Query('access_token') token: string,
    @Headers() headers: Record<string, string | undefined>,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    try {
      this.send(res, await this.wopi.operate(id, token, headers, () => this.body(req)));
    } catch (err) {
      if ((err as { tooLarge?: boolean }).tooLarge) return this.send(res, { status: 413 });
      throw err;
    }
  }
}
