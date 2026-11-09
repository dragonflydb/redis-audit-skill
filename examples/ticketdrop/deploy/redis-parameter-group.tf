# Production cache for TicketDrop.
resource "aws_elasticache_parameter_group" "ticketdrop" {
  name   = "ticketdrop-redis7"
  family = "redis7"

  parameter { name = "maxmemory-policy"  value = "allkeys-lfu" }
  parameter { name = "appendonly"        value = "yes" }  
  parameter { name = "notify-keyspace-events" value = "Ex" }
}

resource "aws_elasticache_replication_group" "ticketdrop" {
  replication_group_id = "ticketdrop"
  engine               = "redis"
  engine_version       = "7.1"
  node_type            = "cache.r6g.2xlarge"
  num_cache_clusters   = 2
  parameter_group_name = aws_elasticache_parameter_group.ticketdrop.name
}
