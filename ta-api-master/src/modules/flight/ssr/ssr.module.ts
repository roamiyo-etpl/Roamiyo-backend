import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SsrService } from './ssr.service';
import { SsrController } from './ssr.controller';
import { SsrCacheService } from './ssr-cache.service';
import { SsrResponseCacheEntity } from 'src/shared/entities/ssr-response-cache.entity';
import { ErrorLogs } from 'src/shared/entities/error-logs.entity';
import { SupplierLogUtility } from 'src/shared/utilities/flight/supplier-log.utility';
import { GenericRepo } from 'src/shared/utilities/flight/generic-repo.utility';

@Module({
  imports: [TypeOrmModule.forFeature([SsrResponseCacheEntity, ErrorLogs])],
  controllers: [SsrController],
  /* SupplierLogUtility + GenericRepo provided here, not via ProviderModule (ProviderModule imports SsrModule) */
  providers: [SsrService, SsrCacheService, SupplierLogUtility, GenericRepo],
  exports: [SsrCacheService],
})
export class SsrModule {}
