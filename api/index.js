const { app, initDatabase } = require('../main');

module.exports = async (req, res) => {
  await initDatabase();
  return app(req, res);
};
