// Local runner: `npm start` -> http://localhost:3000
// Without DATABASE_URL it uses a local database folder (data/pglite). With DATABASE_URL it uses your online PostgreSQL.
const express = require('express'), path = require('path'), app = require('./app');
app.use(express.static(path.join(__dirname, 'public')));
const PORT = process.env.PORT || 3000;
app.listen(PORT, process.env.HOST || '0.0.0.0', () => console.log('Patient’s Appointment & Record Management System running on http://localhost:' + PORT));
