import { comparePolicies } from '../../src/lab.js';

self.onmessage = ({ data }) => {
  try {
    self.postMessage({ report: comparePolicies(data) });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
