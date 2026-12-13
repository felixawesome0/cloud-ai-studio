'use strict';
const test = require('node:test');
const assert = require('node:assert');

const models = [
  { id: 'q14', type: 'chat', engine: 'gguf', needGb: 10.1 },
  { id: 'q27', type: 'chat', engine: 'gguf', needGb: 19 },
  { id: 'huge', type: 'chat', engine: 'gguf', needGb: 40 },
  { id: 'tf-1.5b', type: 'chat', hf: 'Qwen/Qwen2.5-1.5B-Instruct' },
];
global.chatModels = () => models;
global.allRuntimes = () => [{ id: 'kaggle:ada', provider: 'kaggle', username: 'ada' }, { id: 'me@x.com', provider: 'google', email: 'me@x.com' }];
const { gpuModelsFor } = require('../src/renderer/gpuPanel');

test('GPU panel: the models offered fit the GPU you picked', () => {
  assert.deepStrictEqual(gpuModelsFor({}).map((m) => m.id), ['q14', 'q27', 'huge', 'tf-1.5b'], 'Auto: every model');
  assert.deepStrictEqual(gpuModelsFor({ gpu: 'kaggle:ada' }).map((m) => m.id), ['q14', 'q27'], 'Kaggle 2×T4: GGUF models up to 29 GB (they stay loaded)');
  assert.deepStrictEqual(gpuModelsFor({ gpu: 'me@x.com' }).map((m) => m.id), ['q14', 'tf-1.5b'], 'Colab T4: up to 14.5 GB');
  assert.deepStrictEqual(gpuModelsFor({ gpu: 'kaggle:gone' }).length, 4, 'an account that no longer exists = Auto');
});
