import { describe, expect, it } from 'vitest';

import { DocumentService } from '../../server/documentService.js';
import { JsonRepository } from '../../server/repository.js';
import { deepComponentMeasurementDocument } from '../model/deepComponentFixture.js';

describe('DocumentService layout validation', () => {
  it('constructs from a valid 9,999-node component dependency chain without overflowing', () => {
    const document = deepComponentMeasurementDocument();

    expect(() => new DocumentService(new JsonRepository('unused'), document)).not.toThrow();
  });
});
