#!/usr/bin/env node
const webpack = require('/Users/shibi1306/llm_friendly/extension/node_modules/webpack');
const config = require('/Users/shibi1306/llm_friendly/extension/webpack.config')({}, {mode: 'production'});
const compiler = webpack(config);
compiler.run((err, stats) => {
  if (err) { console.error(err); process.exit(1); }
  const info = stats.toJson({all: false, errors: true, warnings: true});
  if (info.errors?.length) { console.error('Build errors:', info.errors); process.exit(1); }
  console.log('Build complete');
  compiler.close(() => process.exit(0));
});
