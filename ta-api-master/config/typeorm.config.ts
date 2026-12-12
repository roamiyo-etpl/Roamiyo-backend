import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModuleAsyncOptions } from '@nestjs/typeorm';

export const typeOrmConfig: TypeOrmModuleAsyncOptions = {
    imports: [ConfigModule],
    inject: [ConfigService],
    useFactory: async (configService: ConfigService) => ({
        type: 'postgres',
        host: configService.get('main_db.host'),
        port: configService.get('main_db.port'),
        username: configService.get('main_db.username'),
        password: configService.get('main_db.password'),
        database: configService.get('main_db.database'),
        synchronize: configService.get('main_db.synchronize'),
        ssl: { rejectUnauthorized: false },
        entities: [__dirname + '/../**/*.entity{.ts,.js}'],
        // pg pool: detect connections RDS/network dropped and never wait forever for the DB
        extra: {
            max: 20, // connections in the pool (default 10), shared by user requests and hotel dumps
            keepAlive: true, // TCP keepalive so a dropped connection errors out instead of hanging
            keepAliveInitialDelayMillis: 10000, // first keepalive probe after 10s idle (OS default is 2h)
            idleTimeoutMillis: 30000, // close connections unused for 30s, before a firewall/NAT drops them silently
            connectionTimeoutMillis: 10000, // fail after 10s if no connection can be opened/taken from the pool
            query_timeout: 120000, // fail a query with no reply after 120s (covers the slow hotel dump queries)
        },
    }),
};
