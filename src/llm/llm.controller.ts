import { Controller, Post, Res, Body } from '@nestjs/common';
import type { Response } from 'express';
import { LlmService } from './llm.service.js';
import { RequirementService } from './requirement.service.js';

@Controller('api/langchain')
export class LlmController {
  constructor(
    private readonly llmService: LlmService,
    private readonly requirementService: RequirementService,
  ) {}

  @Post('batch')
  async batch(@Body() body: { inputs: string[] }) {
    const results = await this.llmService.batchDemo(body.inputs);
    return { results };
  }

  @Post('stream')
  async stream(@Body() body: { input: string }, @Res() res: Response) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const stream = await this.llmService.streamDemo(body.input);

    for await (const chunk of stream) {
      res.write(chunk.content);
    }

    res.end();
  }

  @Post('invoke')
  async invoke(@Body() body: { input: string }) {
    const result = await this.llmService.invokeDemo(body.input);
    return { result };
  }

  @Post('prompt-preview')
  async promptPreview(@Body() body: { input: string }) {
    const messages = await this.llmService.previewRequirementPrompt(body.input);
    return { messages };
  }

  @Post('prompt-to-model')
  async promptToModel(@Body() body: { input: string }) {
    const result = await this.llmService.invokeRequirementPrompt(body.input);
    return { result };
  }

  @Post('chain-invoke')
  async chainInvoke(@Body() body: { input: string }) {
    const result = await this.llmService.chainInvoke(body.input);
    return { result };
  }

  @Post('chain-stream')
  async chainStream(@Body() body: { input: string }, @Res() res: Response) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const stream = await this.llmService.chainStream(body.input);

    for await (const chunk of stream) {
      res.write(chunk);
    }

    res.end();
  }

  @Post('chain-batch')
  async chainBatch(@Body() body: { inputs: string[] }) {
    const results = await this.llmService.chainBatch(body.inputs);
    return { results };
  }

  @Post('structured')
  async structured(@Body() body: { input: string }) {
    const result = await this.requirementService.extract(body.input);
    return { result };
  }

  @Post('tool-bind')
  async toolBind(@Body() body: { input: string }) {
    const result = await this.llmService.toolBind(body.input);
    return { result };
  }

  @Post('tool-loop')
  async toolLoop(@Body() body: { input: string }) {
    const result = await this.llmService.toolLoop(body.input);
    return { result };
  }

  // @Post('prompt-preview')
  // async promptPreview(@Body() body: { input: string }) {
  //   return this.llmService.promptPreview(body.input);
  // }
}
