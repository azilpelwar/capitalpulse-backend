# API Usage Examples

Complete API examples with no hardcoded values. All data must be provided by the client.

## User Management API

### 1. Create User

**Required before using any other APIs**

```bash
POST /users
Content-Type: application/json

{
  "userId": "user_abc123",
  "email": "john.doe@example.com",
  "name": "John Doe",
  "pictureUrl": "https://example.com/avatar.jpg",
  "portfolioName": "My Investment Portfolio"
}
```

Response:
```json
{
  "success": true,
  "data": {
    "userId": "user_abc123",
    "email": "john.doe@example.com",
    "name": "John Doe",
    "pictureUrl": "https://example.com/avatar.jpg",
    "createdAt": "2024-01-15T10:30:00Z"
  }
}
```

### 2. Get User

```bash
GET /users/user_abc123
```

Response:
```json
{
  "success": true,
  "data": {
    "userId": "user_abc123",
    "email": "john.doe@example.com",
    "name": "John Doe",
    "pictureUrl": "https://example.com/avatar.jpg",
    "createdAt": "2024-01-15T10:30:00Z",
    "updatedAt": "2024-01-15T10:30:00Z"
  }
}
```

### 3. Update User

```bash
PUT /users/user_abc123
Content-Type: application/json

{
  "name": "John M. Doe",
  "email": "john.m.doe@example.com"
}
```

### 4. Delete User

```bash
DELETE /users/user_abc123
```

## Portfolio API

**Note: User must exist before using portfolio APIs**

### 1. Add Holdings

```bash
POST /portfolio
Content-Type: application/json
X-User-ID: user_abc123

{
  "symbol": "AAPL",
  "companyName": "Apple Inc.",
  "shares": 10,
  "averagePurchasePrice": 150.00,
  "currentPrice": 180.00,
  "currency": "USD",
  "broker": "manual",
  "purchaseDate": "2024-01-01T00:00:00Z",
  "notes": "Long term investment",
  "tags": ["tech", "blue-chip"]
}
```

Response:
```json
{
  "success": true,
  "data": {
    "userId": "user_abc123",
    "symbol": "AAPL",
    "companyName": "Apple Inc.",
    "shares": 10,
    "averagePurchasePrice": 150.00,
    "currentPrice": 180.00,
    "totalInvested": 1500.00,
    "currentValue": 1800.00,
    "pnl": 300.00,
    "currency": "USD",
    "broker": "manual",
    "notes": "Long term investment",
    "tags": ["tech", "blue-chip"],
    "lastUpdated": "2024-01-15T10:30:00Z"
  }
}
```

### 2. Get All Holdings

```bash
GET /portfolio
X-User-ID: user_abc123
```

### 3. Get Portfolio Summary

```bash
GET /portfolio?summary=true
X-User-ID: user_abc123
```

Response:
```json
{
  "holdings": [...],
  "summary": {
    "totalHoldings": 3,
    "totalInvested": 10000.00,
    "totalValue": 11500.00,
    "totalUnrealizedGainLoss": 1500.00,
    "overallGainLossPercentage": 15.0,
    "currencies": {
      "USD": {
        "totalInvested": 10000.00,
        "totalValue": 11500.00,
        "unrealizedGainLoss": 1500.00,
        "gainLossPercentage": 15.0
      }
    }
  }
}
```

### 4. Update Holding

```bash
PUT /portfolio/AAPL
Content-Type: application/json
X-User-ID: user_abc123

{
  "currentPrice": 185.00,
  "shares": 15
}
```

Set the sector of a holding no sector source covers (one of the 11 standard
sectors; `null` clears it). It is saved by ISIN, else symbol, so a statement
re-import keeps it, and a sector from an exchange list always wins over it.
The response carries `sector` and `sectorChoice`.

```bash
PUT /portfolio/AVONMORE.NS
Content-Type: application/json

{ "sector": "Financials" }
```

### 5. Delete Holding

```bash
DELETE /portfolio/AAPL
X-User-ID: user_abc123
```

## Broker Integration API

### 1. Connect Kite Account

**Step 1: Initiate OAuth**

```bash
POST /broker/kite/auth
Content-Type: application/json
X-User-ID: user_abc123

{}
```

Response:
```json
{
  "success": true,
  "brokerType": "kite",
  "authUrl": "https://kite.trade/connect/login?api_key=xxx&state=yyy",
  "state": "encoded_state_string",
  "message": "Redirect user to authUrl to complete Kite authorization"
}
```

**Step 2: User authorizes on Kite website**

**Step 3: Handle callback**

```bash
POST /auth/kite/callback
Content-Type: application/json
X-User-ID: user_abc123

{
  "request_token": "token_from_kite",
  "state": "encoded_state_string"
}
```

Response:
```json
{
  "success": true,
  "brokerType": "kite",
  "message": "Kite account connected successfully",
  "broker": {
    "kiteUserId": "ABC123",
    "userName": "John Doe",
    "email": "john@example.com",
    "connectedAt": "2024-01-15T10:30:00Z"
  }
}
```

### 2. Check Broker Status

```bash
GET /broker/status
X-User-ID: user_abc123
```

Response:
```json
{
  "success": true,
  "userId": "user_abc123",
  "totalConnections": 1,
  "activeConnections": 1,
  "brokers": {
    "kite": {
      "connected": true,
      "connectedAt": "2024-01-15T10:30:00Z",
      "lastSyncAt": "2024-01-15T12:00:00Z",
      "userName": "John Doe",
      "email": "john@example.com"
    }
  }
}
```

### 3. Sync Holdings from Kite

```bash
GET /broker/kite/holdings
X-User-ID: user_abc123
```

Response:
```json
{
  "success": true,
  "message": "Holdings synced successfully",
  "data": {
    "totalHoldings": 15,
    "lastSyncAt": "2024-01-15T12:00:00Z"
  }
}
```

### 4. Disconnect Broker

```bash
DELETE /broker/kite/disconnect
X-User-ID: user_abc123
```

Response:
```json
{
  "success": true,
  "message": "Kite account disconnected successfully"
}
```

## Complete Workflow Example

### 1. Create a new user

```bash
curl -X POST https://api.yourapp.com/users \
  -H "Content-Type: application/json" \
  -d '{
    "userId": "user_123",
    "email": "investor@example.com",
    "name": "Jane Investor"
  }'
```

### 2. Add manual holdings

```bash
curl -X POST https://api.yourapp.com/portfolio \
  -H "Content-Type: application/json" \
  -H "X-User-ID: user_123" \
  -d '{
    "symbol": "GOOGL",
    "shares": 5,
    "averagePurchasePrice": 2800.00,
    "currentPrice": 2900.00,
    "currency": "USD",
    "broker": "manual"
  }'
```

### 3. Connect broker and sync

```bash
# Initiate Kite OAuth
curl -X POST https://api.yourapp.com/broker/kite/auth \
  -H "X-User-ID: user_123"

# User completes OAuth on Kite website

# System handles callback automatically

# Sync holdings
curl -X GET https://api.yourapp.com/broker/kite/holdings \
  -H "X-User-ID: user_123"
```

### 4. View portfolio

```bash
curl -X GET https://api.yourapp.com/portfolio?summary=true \
  -H "X-User-ID: user_123"
```

## Error Responses

### User Does Not Exist

```json
{
  "error": "Portfolio API Error",
  "message": "User user_123 does not exist. Please create user first.",
  "timestamp": "2024-01-15T12:00:00Z"
}
```

### Invalid Request

```json
{
  "error": "Validation failed",
  "errors": [
    "userId is required",
    "email must be valid"
  ]
}
```

### Broker Not Connected

```json
{
  "error": "Kite account not connected",
  "message": "Please connect your Kite account first"
}
```

## Notes

- **All user data must be provided** - no hardcoded emails or names
- **User must exist before using portfolio/broker APIs**
- **X-User-ID header required** for all portfolio and broker APIs
- **All prices and values come from API requests** - no assumptions
- **Broker data comes from OAuth responses** - not invented

