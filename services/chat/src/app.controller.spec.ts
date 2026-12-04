import { Test, TestingModule } from '@nestjs/testing';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { RequirementService } from './llm/requirement.service.js';

describe('AppController', () => {
  let appController: AppController;

  beforeEach(async () => {
    const app: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        AppService,
        // AppController 现在还依赖 RequirementService，
        // 这里用桩对象代替真实实现：本文件只关心控制器自身行为，
        // 不需要（也不应该）真的去调用模型。
        { provide: RequirementService, useValue: { extract: vi.fn() } },
      ],
    }).compile();

    appController = app.get<AppController>(AppController);
  });

  describe('getHello', () => {
    it('should return the current chat service message', () => {
      expect(appController.getHello()).toEqual({
        message: 'Hello from Chat, shared APP_NAME=llm',
      });
    });
  });
});
