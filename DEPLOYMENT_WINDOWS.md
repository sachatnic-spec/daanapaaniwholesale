# DaanaPaani Traders - Windows Deployment

## Build package

Use:

`DaanaPaani-Traders-Windows-Build.zip`

## Windows requirements

1. Install PostgreSQL 16 or 17.
2. Install Node.js 20 or newer.
3. PostgreSQL user: `postgres`
4. PostgreSQL password: `postgres`
5. Application port: `3000`

## Deploy on another Windows machine

1. Install PostgreSQL and Node.js.
2. Extract the ZIP to a folder, for example `C:\DaanaPaani-Traders`.
3. Open Command Prompt in that folder.
4. Run:

```bat
npm install --omit=dev
start-app.bat
```

5. Open:

```text
http://localhost:3000
```

## Database setup

The Node server initializes the database schema automatically when the `wholesale_shop_db` database exists.

Create it using pgAdmin or psql:

```sql
CREATE DATABASE wholesale_shop_db;
```

If the PostgreSQL password is different, edit these values in `start-app.bat`:

```bat
set PGHOST=localhost
set PGPORT=5432
set PGDATABASE=wholesale_shop_db
set PGUSER=postgres
set PGPASSWORD=postgres
set PORT=3000
```

You can also set environment variables externally before starting the application.

## Stop and restart

Stop: close the server Command Prompt or press `Ctrl+C`.
Restart: run `start-app.bat`.

## Oracle Cloud Always Free deployment

The app and PostgreSQL can run together on one Ubuntu VM. Oracle's current Always Free allocation includes up to 2 OCPUs and 12 GB RAM for Ampere A1 in the home region; confirm the Console labels the chosen shape **Always Free-eligible** before creating it. Availability is not guaranteed, idle instances may be reclaimed, and free-tier terms can change. See [Oracle's current Always Free resource limits](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm).

### 1. Create the VM

In Oracle Cloud Console, create a VM instance with:

- Ubuntu 22.04 or 24.04, and the `VM.Standard.A1.Flex` Ampere shape.
- Up to 2 OCPUs and 12 GB memory within your Always Free allowance.
- The default boot volume, a public IPv4 address, and an SSH public key you control.
- In the subnet security list or network security group, allow inbound TCP 22 from your own IP and TCP 80/443 from the internet. Do not expose PostgreSQL port 5432 or Node port 3000.

If Oracle reports that the shape is out of capacity, try another availability domain or retry later. Keep your SSH private key on your computer and never send it in chat.

### 2. Install Node.js and PostgreSQL

Connect from Windows PowerShell, replacing the key path and VM IP:

```powershell
ssh -i "C:\path\to\oci-private-key.key" ubuntu@PUBLIC_IP
```

In the SSH session:

```bash
sudo apt update
sudo apt install -y postgresql postgresql-contrib curl ca-certificates
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs unzip
node --version
```

### 3. Create an application database user

On the VM, open PostgreSQL:

```bash
sudo -u postgres psql
```

Create a dedicated login and database (replace the placeholder with a unique, strong password; do not reuse your Oracle password):

```sql
CREATE ROLE daanapaani_app LOGIN PASSWORD 'REPLACE_WITH_A_STRONG_PASSWORD';
CREATE DATABASE wholesale_shop_db OWNER daanapaani_app;
\q
```

Do not open port 5432 to the internet; the app connects to PostgreSQL locally.

### 4. Copy and start the app

From the repository root in Windows PowerShell, create an archive without `node_modules`, Git history, or editor history:

```powershell
Compress-Archive -Path *.html,assets,css,js,server,sql,package.json,package-lock.json -DestinationPath .\Daanapaani-Oracle.zip -Force
scp -i "C:\path\to\oci-private-key.key" .\Daanapaani-Oracle.zip ubuntu@PUBLIC_IP:/home/ubuntu/
```

Back in the VM SSH session:

```bash
sudo mkdir -p /opt/daanapaani
sudo unzip -o /home/ubuntu/Daanapaani-Oracle.zip -d /opt/daanapaani
sudo chown -R ubuntu:ubuntu /opt/daanapaani
cd /opt/daanapaani
npm ci --omit=dev
```

Create a protected environment file:

```bash
sudo nano /etc/daanapaani.env
```

Add these values, using the same database password created above:

```text
NODE_ENV=production
PORT=3000
PGHOST=127.0.0.1
PGPORT=5432
PGDATABASE=wholesale_shop_db
PGUSER=daanapaani_app
PGPASSWORD=REPLACE_WITH_A_STRONG_PASSWORD
```

Restrict access to that file:

```bash
sudo chmod 600 /etc/daanapaani.env
```

Create a `systemd` service:

```bash
sudo nano /etc/systemd/system/daanapaani.service
```

Add:

```ini
[Unit]
Description=DaanaPaani Traders
After=network.target postgresql.service

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/opt/daanapaani
EnvironmentFile=/etc/daanapaani.env
ExecStart=/usr/bin/node /opt/daanapaani/server/server.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Enable the service and check its startup logs:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now daanapaani
sudo systemctl status daanapaani
sudo journalctl -u daanapaani -n 100 --no-pager
```

### 5. Add HTTPS

Point a domain's DNS A record at the VM's public IP. Install Nginx and Certbot:

```bash
sudo apt install -y nginx certbot python3-certbot-nginx
sudo nano /etc/nginx/sites-available/daanapaani
```

Use this Nginx site configuration, replacing `example.com` with your domain:

```nginx
server {
    listen 80;
    server_name example.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Enable the site, test Nginx, then obtain a free Let's Encrypt certificate:

```bash
sudo ln -s /etc/nginx/sites-available/daanapaani /etc/nginx/sites-enabled/daanapaani
sudo nginx -t
sudo systemctl reload nginx
sudo certbot --nginx -d example.com
```

Allow inbound ports 80/443 in both OCI networking rules and the VM firewall; keep ports 3000 and 5432 private. Do not send customer passwords or billing data over plain HTTP.

Open `https://example.com` and verify the site loads. If the service fails, inspect it with `sudo journalctl -u daanapaani -n 100 --no-pager`.

The app keeps login sessions in process memory, so run exactly one Node.js instance unless session storage is changed. The database must be reachable at startup; the app initializes its schema when the database is empty. Set up database backups and test a restore before using this for live customer transactions.

### Test on an existing Oracle Linux Micro VM

The E2.1.Micro has 1 GB RAM and is for a basic test only, not a 500-user production deployment. Oracle Linux instances normally use the `opc` SSH account (not `root`). Keep port 3000 closed to the internet; use an SSH tunnel to view the test site.

From Windows PowerShell, create the application archive and copy it to the VM:

```powershell
Compress-Archive -Path *.html,assets\daana-paani-logo.svg,assets\daana-paani-logosss.svg,assets\default-customer.png,css,js,server,sql,package.json,package-lock.json -DestinationPath .\Daanapaani-Oracle.zip -Force
scp -i "C:\path\to\oci-private-key.key" .\Daanapaani-Oracle.zip opc@PUBLIC_IP:/home/opc/
```

Connect to the VM:

```powershell
ssh -i "C:\path\to\oci-private-key.key" opc@PUBLIC_IP
```

On Oracle Linux, install dependencies, initialize PostgreSQL if this is its first start, and create the app database:

```bash
sudo dnf install -y curl unzip postgresql-server postgresql-contrib
curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
sudo dnf install -y nodejs
sudo postgresql-setup --initdb
sudo systemctl enable --now postgresql
sudo -u postgres psql
```

In the PostgreSQL prompt:

```sql
CREATE ROLE daanapaani_app LOGIN PASSWORD 'REPLACE_WITH_A_STRONG_PASSWORD';
CREATE DATABASE wholesale_shop_db OWNER daanapaani_app;
\q
```

Extract and install the app:

```bash
sudo mkdir -p /opt/daanapaani
sudo unzip -o /home/opc/Daanapaani-Oracle.zip -d /opt/daanapaani
sudo chown -R opc:opc /opt/daanapaani
cd /opt/daanapaani
npm ci --omit=dev
```

Create `/home/opc/daanapaani.env` with mode `600` and these values (use the same database password):

```text
NODE_ENV=production
PORT=3000
PGHOST=127.0.0.1
PGPORT=5432
PGDATABASE=wholesale_shop_db
PGUSER=daanapaani_app
PGPASSWORD=REPLACE_WITH_A_STRONG_PASSWORD
```

```bash
chmod 600 /home/opc/daanapaani.env
set -a
source /home/opc/daanapaani.env
set +a
npm start
```

In a second Windows PowerShell window, forward the app port securely:

```powershell
ssh -i "C:\path\to\oci-private-key.key" -L 3000:127.0.0.1:3000 opc@PUBLIC_IP
```

While that SSH tunnel is open, browse to `http://localhost:3000`. This is a private test connection; do not expose port 3000 publicly or use this Micro VM for real customer transactions.

## PostgreSQL service

If PostgreSQL is stopped:

```bat
net start postgresql-x64-16
```

Replace `16` with your installed PostgreSQL major version.
