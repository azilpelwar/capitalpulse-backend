/**
 * Clerk Webhook Handler - User Sync
 * 
 * Syncs Clerk users to PostgreSQL database
 * Handles user.created, user.updated, user.deleted events
 */

const usersModel = require('../../database/models/users');
const portfoliosModel = require('../../database/models/portfolios');
const { Webhook } = require('svix');
const { createClerkClient } = require('@clerk/backend');

const { getSecrets } = require('../../shared/secrets');

// Read from SSM at runtime (src/shared/secrets.js); no longer Lambda env vars.
// A missing CLERK_WEBHOOK_SECRET still fails closed in verifyWebhookSignature.
let CLERK_WEBHOOK_SECRET = null;
let CLERK_SECRET_KEY = null;
let clerk = null;
let secretsLoaded = false;

async function loadClerkSecrets() {
    if (secretsLoaded) return;
    const secrets = await getSecrets([], { optional: ['CLERK_WEBHOOK_SECRET', 'CLERK_SECRET_KEY'] });
    CLERK_WEBHOOK_SECRET = secrets.CLERK_WEBHOOK_SECRET || null;
    CLERK_SECRET_KEY = secrets.CLERK_SECRET_KEY || null;
    clerk = CLERK_SECRET_KEY ? createClerkClient({ secretKey: CLERK_SECRET_KEY }) : null;
    secretsLoaded = true;
}

/**
 * Webhook Handler
 */
exports.handler = async (event) => {
    console.log('Clerk webhook received');
    
    try {
        await loadClerkSecrets();
        // Verify webhook signature using Svix library
        // This will throw an error if signature is invalid
        const payload = verifyWebhookSignature(event.body, event.headers);
        
        const eventType = payload.type;
        const userData = payload.data;
        
        console.log('Processing webhook event:', eventType);
        console.log('User ID:', userData.id);
        
        // Handle different event types
        switch (eventType) {
            case 'user.created':
                await handleUserCreated(userData);
                break;
                
            case 'user.updated':
                await handleUserUpdated(userData);
                break;
                
            case 'user.deleted':
                await handleUserDeleted(userData);
                break;
                
            default:
                console.log('Unhandled event type:', eventType);
        }
        
        return createResponse(200, { 
            received: true, 
            eventType,
            userId: userData.id 
        });
        
    } catch (error) {
        console.error('Webhook processing error:', error);
        return createResponse(400, { 
            error: 'Webhook processing failed'
        });
    }
};

/**
 * Extract email from Clerk user data
 * If email not in webhook payload, fetch from Clerk API
 * 
 * @param {Object} userData - User data from webhook
 * @returns {Promise<string|null>} Email address or null if not found
 */
async function extractEmail(userData) {
    console.log('Extracting email for user:', userData.id);
    
    // Check if email_addresses array has data
    if (userData.email_addresses && userData.email_addresses.length > 0) {
        // Find primary email
        const primaryEmail = userData.email_addresses.find(
            email => email.id === userData.primary_email_address_id
        );
        
        if (primaryEmail?.email_address) {
            console.log('Email found in webhook payload:', primaryEmail.email_address);
            return primaryEmail.email_address;
        }
        
        // Fallback to first email
        const firstEmail = userData.email_addresses[0]?.email_address;
        if (firstEmail) {
            console.log('Using first email from array:', firstEmail);
            return firstEmail;
        }
    }
    
    // Email not in webhook payload - fetch from Clerk API
    console.log('Email not in webhook, fetching from Clerk API...');
    
    if (!CLERK_SECRET_KEY || !clerk) {
        console.error('CLERK_SECRET_KEY not configured, cannot fetch user from API');
        return null;
    }
    
    try {
        const completeUser = await clerk.users.getUser(userData.id);
        
        console.log('Fetched complete user from Clerk API');
        
        if (completeUser.emailAddresses && completeUser.emailAddresses.length > 0) {
            // Find primary email
            const primaryEmail = completeUser.emailAddresses.find(
                email => email.id === completeUser.primaryEmailAddressId
            );
            
            if (primaryEmail?.emailAddress) {
                console.log('Email found via API (primary):', primaryEmail.emailAddress);
                return primaryEmail.emailAddress;
            }
            
            // Fallback to first email
            const firstEmail = completeUser.emailAddresses[0]?.emailAddress;
            if (firstEmail) {
                console.log('Email found via API (first):', firstEmail);
                return firstEmail;
            }
        }
        
        console.error('No email found even after API call');
        return null;
        
    } catch (apiError) {
        console.error('Failed to fetch user from Clerk API:', apiError.message);
        console.error('API Error details:', apiError);
        return null;
    }
}

/**
 * Handle user.created event
 */
async function handleUserCreated(userData) {
    try {
        console.log('Creating new user:', userData.id);
        
        // Extract email (will call Clerk API if needed)
        const email = await extractEmail(userData);
        
        if (!email) {
            throw new Error(
                `Could not extract email for user ${userData.id}. ` +
                `Email is required for user creation. ` +
                `Please ensure user has verified email in Clerk.`
            );
        }
        
        const firstName = userData.first_name || '';
        const lastName = userData.last_name || '';
        const pictureUrl = userData.profile_image_url || userData.image_url || '';
        
        // Create user in database
        const user = await usersModel.createUser({
            userId: userData.id,
            firstName: firstName,
            lastName: lastName,
            email: email,
            pictureUrl: pictureUrl
        });
        
        console.log('User created successfully:', user.user_id);
        
        // Create default portfolio for new user
        await portfoliosModel.createPortfolio(userData.id, {
            name: 'My Portfolio',
            description: 'Default portfolio'
        });
        
        console.log('Default portfolio created for user:', userData.id);
        
    } catch (error) {
        console.error('Error creating user:', error);
        
        // If user already exists, update instead
        if (error.message?.includes('already exists') || error.code === '23505') {
            console.log('User already exists, updating instead');
            await handleUserUpdated(userData);
        } else {
            throw error;
        }
    }
}

/**
 * Handle user.updated event
 */
async function handleUserUpdated(userData) {
    try {
        console.log('Updating user:', userData.id);
        
        // Extract email (will call Clerk API if needed)
        const email = await extractEmail(userData);
        
        if (!email) {
            console.warn('Cannot update user - email not available');
            console.warn('User ID:', userData.id);
            return;
        }
        
        const firstName = userData.first_name || '';
        const lastName = userData.last_name || '';
        const pictureUrl = userData.profile_image_url || userData.image_url || '';
        
        // Check if user exists
        const existingUser = await usersModel.getUserById(userData.id);
        
        if (!existingUser) {
            console.log('User does not exist, creating instead');
            await handleUserCreated(userData);
            return;
        }
        
        // Update user in database
        await usersModel.updateUser(userData.id, {
            firstName: firstName,
            lastName: lastName,
            email: email,
            pictureUrl: pictureUrl || existingUser.picture_url
        });
        
        console.log('User updated successfully:', userData.id);
        
    } catch (error) {
        console.error('Error updating user:', error);
        throw error;
    }
}

/**
 * Handle user.deleted event
 */
async function handleUserDeleted(userData) {
    try {
        console.log('Deleting user:', userData.id);
        
        // Check if user exists
        const existingUser = await usersModel.getUserById(userData.id);
        
        if (!existingUser) {
            console.log('User does not exist in database, skipping deletion');
            return;
        }
        
        console.log('User found in database:', {
            userId: existingUser.user_id,
            email: existingUser.email,
            name: `${existingUser.first_name} ${existingUser.last_name}`
        });
        
        // TODO: Implement soft delete instead of hard delete
        // Reasons:
        // 1. Preserve audit trail and historical data
        // 2. Allow data recovery if user deletion was accidental
        // 3. Keep portfolio/holdings history for analytics
        // 4. Comply with data retention requirements
        // 
        // Implementation:
        // - Add 'deleted_at' TIMESTAMP column to users table
        // - Set deleted_at = CURRENT_TIMESTAMP instead of DELETE
        // - Update queries to filter WHERE deleted_at IS NULL
        // - Create cleanup job to permanently delete after retention period
        
        // Delete user and all related records explicitly
        // This deletes records from:
        // - broker_connections (broker integrations)
        // - holdings (portfolio holdings)
        // - portfolios (user portfolios)
        // - users (main user record)
        // Note: Sessions are managed by Clerk JWT system, not stored in database
        const deletionSummary = await usersModel.deleteUserWithRelatedRecords(userData.id);
        
        console.log('User and related records deleted successfully:', deletionSummary);
        
    } catch (error) {
        console.error('Error deleting user:', error);
        throw error;
    }
}

/**
 * Verify Clerk webhook signature using Svix library
 * @param {string} body - Request body (raw string)
 * @param {Object} headers - Request headers
 * @returns {Object} Verified payload
 * @throws {Error} If signature verification fails
 */
function verifyWebhookSignature(body, headers) {
    if (!CLERK_WEBHOOK_SECRET) {
        // Fail closed: never process an unsigned payload (it can create or delete users).
        console.error('CLERK_WEBHOOK_SECRET not configured; rejecting webhook');
        throw new Error('Webhook secret not configured');
    }
    
    try {
        // Create Svix webhook verifier
        const wh = new Webhook(CLERK_WEBHOOK_SECRET);
        
        // Verify and parse the payload
        // Svix library handles all signature verification internally
        const payload = wh.verify(body, {
            'svix-id': headers['svix-id'] || headers['Svix-Id'],
            'svix-timestamp': headers['svix-timestamp'] || headers['Svix-Timestamp'],
            'svix-signature': headers['svix-signature'] || headers['Svix-Signature']
        });
        
        return payload;
        
    } catch (error) {
        console.error('Webhook signature verification failed:', error.message);
        throw new Error('Invalid webhook signature');
    }
}

/**
 * Create standardized response
 */
function createResponse(statusCode, body) {
    return {
        statusCode,
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
    };
}

