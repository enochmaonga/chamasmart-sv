
const express = require('express');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const cors = require('cors');

// Load environment variables before importing routes
dotenv.config();

const userRoutes = require('./routes/userRoutes');
const authRoutes = require('./routes/authRoutes');
const passwordRecoveryRoutes = require('./routes/passwordRecoveryRoutes');
const contributionRoutes = require('./routes/contributionRoutes');
const tenantRegRoute = require('./routes/tenantRegRoute');
const dashboardRoutes = require('./routes/dashboardRoutes');
const caseRoutes = require('./routes/caseRoutes');
const expenseRoute = require('./routes/expenseRoute');
const superUserDashboardRoute = require('./routes/superUserDashboardRoute');
const statementRoutes = require('./routes/statementRoutes');
const mpesaRoutes = require('./routes/mpesaRoutes');
const { webhookRouter: c2bWebhookRouter, apiRouter: c2bApiRouter } = require('./routes/mpesaC2bRoutes');

const app = express();

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

// CORS configuration
const allowedOrigins = [
  'https://chamasmart.vercel.app',
  'http://localhost:3000',
  'http://127.0.0.1:3000'
];

if (
  process.env.CLIENT_URL &&
  !allowedOrigins.includes(process.env.CLIENT_URL)
) {
  allowedOrigins.push(process.env.CLIENT_URL);
}

app.use(cors({
  origin: (origin, callback) => {
    if (
      !origin ||
      allowedOrigins.includes(origin) ||
      /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
    ) {
      return callback(null, true);
    }

    return callback(new Error(`CORS blocked for origin: ${origin}`));
  },
  credentials: true
}));

// Health check
app.get('/health', (req, res) => {
  const dbConnected = mongoose.connection.readyState === 1;

  res.status(dbConnected ? 200 : 503).json({
    status: dbConnected ? 'healthy' : 'database_disconnected',
    database: dbConnected ? 'connected' : 'disconnected',
    timestamp: new Date().toISOString()
  });
});

// API routes
app.use('/api', userRoutes);
app.use('/api', authRoutes);
app.use('/api', passwordRecoveryRoutes);
app.use('/api/contributions', contributionRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/cases', caseRoutes);
app.use('/api/tenants', tenantRegRoute);
app.use('/api/expense', expenseRoute);
app.use('/api/superuser', superUserDashboardRoute);
app.use('/api/statements', statementRoutes);
app.use('/api/mpesa', mpesaRoutes);
app.use('/api/mpesa', c2bApiRouter);
app.use('/api/payments', c2bWebhookRouter);

// MongoDB configuration
const MONGO_URI =
  process.env.MONGO_URI ||
  process.env.MONGODB_URI ||
  (process.env.NODE_ENV !== 'production'
    ? 'mongodb://127.0.0.1:27017/chamasmart'
    : null);

const PORT = process.env.PORT || 8001;

// Start the HTTP server first.
// This allows Render to detect an open port even if MongoDB is unavailable.
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`ChamaSmart API running on port ${PORT}`);
});

// MongoDB connection
async function connectToMongoDB() {
  if (!MONGO_URI) {
    console.error(
      'MONGO_URI/MONGODB_URI is missing. Configure it in Render Environment.'
    );
    return;
  }

  while (true) {
    try {
      await mongoose.connect(MONGO_URI, {
        maxPoolSize: 20,
        minPoolSize: 2,
        serverSelectionTimeoutMS: 10000,
        socketTimeoutMS: 45000
      });

      console.log('MongoDB connected successfully');
      return;

    } catch (error) {
      console.error('MongoDB connection failed:', error.message);
      console.log('Retrying MongoDB connection in 10 seconds...');

      await new Promise(resolve => setTimeout(resolve, 10000));
    }
  }
}

// Graceful shutdown
async function shutdown(signal) {
  console.log(`${signal} received. Shutting down...`);

  server.close(async () => {
    try {
      await mongoose.disconnect();
      console.log('MongoDB disconnected');
      process.exit(0);
    } catch (error) {
      console.error('Shutdown error:', error);
      process.exit(1);
    }
  });

  setTimeout(() => {
    console.error('Forced shutdown after timeout');
    process.exit(1);
  }, 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Connect to MongoDB
connectToMongoDB();
