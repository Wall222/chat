import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { SearchService } from './search.service.js';

/**
 * 语义检索路由。
 *
 * 为什么用 POST 而不是 GET？
 * 检索请求体包含「查询文本 + topK」，虽然理论上可以塞进 query string，
 * 但查询文本可能较长且含特殊字符，POST + JSON body 更稳妥；
 * 语义上它也不改变服务端状态，因此显式返回 200（默认 POST 是 201）。
 *
 * 与其它受保护资源一致：类上挂 @UseGuards(JwtAuthGuard)，
 * userId 只从 @CurrentUser()（JWT）取，保证检索范围永远限定在当前用户自己的文档内。
 */
@Controller('api/search')
@UseGuards(JwtAuthGuard)
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  /**
   * POST /api/search
   * body: { query: string, topK?: number }
   * 返回：[{ content, score }]，按相似度从高到低排列。
   */
  @Post()
  @HttpCode(HttpStatus.OK)
  async search(
    @CurrentUser() userId: string,
    @Body() body: { query?: string; topK?: number },
  ) {
    // query 的可空校验放在 service 里（与解析/检索同一条链路），
    // 这里只负责把 HTTP 入参透传下去，保持控制器轻薄。
    return this.searchService.similaritySearch(
      body?.query ?? '',
      userId,
      body?.topK,
    );
  }

  /**
   * POST /api/search/hybrid
   * body: { query: string, topK?: number }
   *
   * 与 POST /api/search 的差异：按 retrieval.mode 走多路召回/重排，
   * 结果的 score 仍是余弦相似度（可能为 null），并附带来源与可溯源字段。
   * 完整诊断只在服务端日志/评测使用，不通过公开接口返回。
   */
  @Post('hybrid')
  @HttpCode(HttpStatus.OK)
  async hybrid(
    @CurrentUser() userId: string,
    @Body() body: { query?: string; topK?: number },
  ) {
    const result = await this.searchService.search(
      body?.query ?? '',
      userId,
      body?.topK,
    );

    return result.documents;
  }
}
