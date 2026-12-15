import { vi, beforeEach } from 'vitest';

// Global setup for Vitest
// Set dummy environment variables for isolated unit testing (CI has no .env file)
process.env.GROQ_API_KEY = 'test_groq_api_key';
process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test';
process.env.RESEND_API_KEY = 're_test_dummy_key';
process.env.BETTER_AUTH_SECRET = 'test_better_auth_secret_minimum_32_chars';
process.env.BETTER_AUTH_URL = 'http://localhost:3000';
process.env.CLOUDINARY_CLOUD_NAME = 'test_cloud';
process.env.CLOUDINARY_API_KEY = 'test_cloudinary_key';
process.env.CLOUDINARY_API_SECRET = 'test_cloudinary_secret';

// Reset all mocks after each test
beforeEach(() => {
  vi.clearAllMocks();
});
