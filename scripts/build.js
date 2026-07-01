const webpack = require('webpack');
const config = require('../webpack.config')({}, { mode: 'production' });
const compiler = webpack(config);
compiler.run((err, stats) => {
  if (err) {
    console.error(err);
    process.exit(1);
  }
  const info = stats.toJson({ all: false, errors: true, warnings: true });
  if (info.errors?.length) {
    console.error('Build errors:', info.errors);
    process.exit(1);
  }
  if (info.warnings?.length) {
    console.log('Warnings:', info.warnings);
  }
  console.log('Build complete');
  compiler.close(() => process.exit(0));
});
