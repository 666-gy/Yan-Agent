'use strict';
function normalize(value = {}) {
  // Legacy tree/grid settings migrate to the only supported presentation.
  return { enabled: value?.enabled === true, style: 'panel' };
}
module.exports = { normalize };
